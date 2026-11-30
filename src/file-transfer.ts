import { Platform } from 'obsidian';
import { AndroidDownloadError } from './error-handler';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { logger } from './logger';

/** Metadata key marking an empty trash object as a deletion record, not an empty file. */
const DELETION_RECORD = 'deletion-record';

const MULTIPART_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50MB
const PART_SIZE_BYTES = 5 * 1024 * 1024; // 5MB
const DEFAULT_CONCURRENCY_LIMIT = 3;

/**
 * Remote mtime of an object: the x-amz-meta-mtime this plugin writes, or the
 * server's LastModified for objects uploaded by other tools (QConsole, CLI).
 */
export function resolveRemoteMtime(
  metadata: Record<string, string> | undefined,
  lastModified: Date | undefined
): number {
  const parsed = metadata?.mtime ? Number(metadata.mtime) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return lastModified ? lastModified.getTime() : 0;
}

/**
 * Whether QStorage can copy this key server-side with CopyObject.
 *
 * Measured against QStorage on 2026-11-28: it reads CopySource literally, with
 * no URL decoding (unlike AWS), so a URL-encoded "a b.md" is NoSuchKey while the
 * raw key works for spaces, "%" and "+". Any non-ASCII character in CopySource
 * fails (AccessDenied raw, NoSuchKey encoded). Those keys are copied by
 * download + upload instead.
 */
export function canCopyServerSide(key: string): boolean {
  return /^[\x20-\x7e]*$/.test(key);
}

interface DownloadResult {
  content: ArrayBuffer;
  remoteMtime: number;
  fileMtime: number;
  lastModified?: Date;
  etag?: string;
}

export interface HeadResult {
  deletionRecord?: boolean;
  remoteMtime: number;
  lastModified?: Date;
  size: number;
  etag: string;
  uploadId?: string;
}

export interface UploadReceipt {
  uploadId: string;
  etag?: string;
}

function randomObjectId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

interface RemoteFileInfo {
  key: string;
  size: number;
  lastModified: Date;
  etag?: string;
}

/**
 * Manages file transfer operations with QStorage via S3 API.
 * Handles upload (with multipart for large files), download, delete, head, and list operations.
 * All operations include proper mtime metadata handling.
 */
export class FileTransferManager {
  private getClient: () => S3Client;
  private bucketName: string;
  private bucketPrefix: string;

  constructor(
    getClient: () => S3Client,
    bucketName: string,
    bucketPrefix: string
  ) {
    this.getClient = getClient;
    this.bucketName = bucketName;
    this.bucketPrefix = bucketPrefix;
  }

  /**
   * Construct S3 key from vault path by prepending bucket prefix.
   * SYNC-13: Prepends bucket prefix to relative vault path.
   */
  private getS3Key(vaultPath: string): string {
    if (this.bucketPrefix === '') {
      return vaultPath;
    }
    return `${this.bucketPrefix}${vaultPath}`;
  }

  /**
   * Upload file using PutObject (for files < 50MB).
   * SYNC-11, SYNC-09: Single PUT with mtime metadata
   */
  async uploadFile(
    vaultPath: string,
    content: ArrayBuffer,
    remoteMtime: number,
    fileMtime = remoteMtime
  ): Promise<UploadReceipt> {
    const client = this.getClient();
    const uploadId = randomObjectId();
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(vaultPath),
      Body: new Uint8Array(content),
      Metadata: {
        mtime: String(remoteMtime),
        'upload-id': uploadId,
        ...(fileMtime !== remoteMtime && { 'file-mtime': String(fileMtime) }),
      },
    });

    return { uploadId, etag: (await client.send(command)).ETag };
  }

  /**
   * Upload file using multipart upload (for files >= 50MB).
   * SYNC-12: Multipart upload with 5MB parts and mtime metadata
   */
  async uploadFileMultipart(
    vaultPath: string,
    content: ArrayBuffer,
    remoteMtime: number,
    fileMtime = remoteMtime
  ): Promise<UploadReceipt> {
    const client = this.getClient();
    const key = this.getS3Key(vaultPath);
    const objectUploadId = randomObjectId();
    let uploadId: string | undefined;

    try {
      // Step 1: Create multipart upload with mtime metadata
      const createCommand = new CreateMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: key,
        Metadata: {
          mtime: String(remoteMtime),
          'upload-id': objectUploadId,
          ...(fileMtime !== remoteMtime && { 'file-mtime': String(fileMtime) }),
        },
      });

      const createResponse = await client.send(createCommand);
      uploadId = createResponse.UploadId;

      if (!uploadId) {
        throw new Error('Failed to create multipart upload: no UploadId received');
      }

      // Step 2: Upload parts in 5MB chunks
      const parts: Array<{ ETag: string; PartNumber: number }> = [];
      const totalBytes = content.byteLength;
      let partNumber = 1;

      for (let offset = 0; offset < totalBytes; offset += PART_SIZE_BYTES) {
        const end = Math.min(offset + PART_SIZE_BYTES, totalBytes);
        const chunk = content.slice(offset, end);

        const uploadPartCommand = new UploadPartCommand({
          Bucket: this.bucketName,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: new Uint8Array(chunk),
        });

        const uploadPartResponse = await client.send(uploadPartCommand);

        if (!uploadPartResponse.ETag) {
          throw new Error(`Failed to upload part ${partNumber}: no ETag received`);
        }

        parts.push({
          ETag: uploadPartResponse.ETag,
          PartNumber: partNumber,
        });

        partNumber++;
      }

      // Step 3: Complete multipart upload
      const completeCommand = new CompleteMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts,
        },
      });

      return { uploadId: objectUploadId, etag: (await client.send(completeCommand)).ETag };
    } catch (error) {
      // Clean up failed multipart upload
      if (uploadId) {
        try {
          const abortCommand = new AbortMultipartUploadCommand({
            Bucket: this.bucketName,
            Key: key,
            UploadId: uploadId,
          });
          await client.send(abortCommand);
        } catch (abortError) {
          // Log abort failure but throw original error
          logger.error('Failed to abort multipart upload:', abortError);
        }
      }
      throw error;
    }
  }

  /**
   * Smart upload dispatcher: automatically selects PutObject or multipart based on file size.
   * Files < 50MB use PutObject, files >= 50MB use multipart upload.
   */
  async upload(
    vaultPath: string,
    content: ArrayBuffer,
    remoteMtime: number,
    fileMtime = remoteMtime
  ): Promise<UploadReceipt> {
    if (content.byteLength < MULTIPART_THRESHOLD_BYTES) {
      return this.uploadFile(vaultPath, content, remoteMtime, fileMtime);
    }
    return this.uploadFileMultipart(vaultPath, content, remoteMtime, fileMtime);
  }

  /**
   * Download file from QStorage.
   * SYNC-06, SYNC-03: Downloads file and extracts mtime from metadata
   */
  async downloadFile(vaultPath: string, listedSize?: number): Promise<DownloadResult> {
    const response = await this.getObject(this.getS3Key(vaultPath), listedSize);

    if (!response.Body) {
      throw new Error(`No body returned for file: ${vaultPath}`);
    }

    // Convert body to ArrayBuffer
    const content = await response.Body.transformToByteArray();
    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    );

    // SYNC-10: mtime from metadata, LastModified as fallback
    const remoteMtime = resolveRemoteMtime(response.Metadata, response.LastModified);
    const fileMtime = resolveRemoteMtime({ mtime: response.Metadata?.['file-mtime'] ?? String(remoteMtime) }, response.LastModified);

    return {
      content: arrayBuffer,
      remoteMtime,
      fileMtime,
      lastModified: response.LastModified,
      etag: response.ETag,
    };
  }

  get downloadConcurrency(): number {
    return Platform.isAndroidApp ? 1 : 3;
  }

  private async getObject(Key: string, listedSize?: number, checked?: { ContentLength?: number; ETag?: string }) {
    const client = this.getClient();
    const object = { Bucket: this.bucketName, Key };
    if (!Platform.isAndroidApp) return client.send(new GetObjectCommand(object));

    // requestUrl buffers the body in native memory before JavaScript can inspect it.
    const limit = 20 * 1024 * 1024;
    const limitMessage = 'File exceeds the 20 MiB Android download limit.';
    if (listedSize !== undefined && listedSize > limit) {
      throw new AndroidDownloadError(limitMessage);
    }
    const head = checked ?? await this.headObject(Key);
    if (!head) throw Object.assign(new Error('File not found on remote.'), { name: 'NoSuchKey' });
    const size = head.ContentLength;
    if (size !== undefined && size > limit) {
      throw new AndroidDownloadError(limitMessage);
    }
    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || !head.ETag) {
      throw new AndroidDownloadError('Could not verify the remote file size and identity for a safe Android download.');
    }
    // A replacement between HEAD and GET must not bypass the size check.
    try {
      return await client.send(new GetObjectCommand({ ...object, IfMatch: head.ETag }));
    } catch (error: any) {
      if (error.$metadata?.httpStatusCode === 412) {
        throw new AndroidDownloadError('Remote file changed before the Android download. Run sync again.');
      }
      throw error;
    }
  }

  /**
   * Delete file from QStorage.
   * SYNC-07: Deletes remote file
   */
  async deleteRemote(vaultPath: string): Promise<void> {
    const client = this.getClient();
    const command = new DeleteObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(vaultPath),
    });

    await client.send(command);
  }

  /**
   * Delete a file remotely, keeping a copy at "<prefix>.trash/<deletion-id>/<path>" so it can
   * be recovered in QConsole. `.trash/**` is excluded from sync, so the copy is
   * never downloaded.
   */
  async trashRemote(vaultPath: string, recheck: () => Promise<boolean>): Promise<void> {
    // QStorage ignores conditional DELETE. Give each deletion its own key so
    // a second device never refreshes a trash object that a prune is deleting.
    const nonce = randomObjectId();
    const deletionId = `${Date.now()}-${nonce}`;
    const trashPath = `.trash/${deletionId}/${vaultPath}`;
    const copied = await this.copyObject(this.getS3Key(vaultPath), this.getS3Key(trashPath));
    const retained = await this.headFile(trashPath);
    if (retained?.size !== copied.size || retained.remoteMtime !== copied.remoteMtime) {
      throw new Error('QStorage could not confirm the trash copy. The original was kept.');
    }
    if (await recheck()) await this.deleteRemote(vaultPath);
  }

  /**
   * Delete a file remotely without keeping a copy, but leave an empty record
   * at the trash key a copy would have, carrying the deleted version's mtime.
   * Other devices then see a deletion, not a file QStorage lost.
   */
  async recordDeletion(vaultPath: string, recheck: () => Promise<boolean>): Promise<void> {
    const deleted = await this.headFile(vaultPath);
    if (!deleted) return;
    const recordPath = `.trash/${Date.now()}-${randomObjectId()}/${vaultPath}`;
    const mtime = String(deleted.remoteMtime);
    await this.getClient().send(new PutObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(recordPath),
      Body: new Uint8Array(0),
      Metadata: { mtime, [DELETION_RECORD]: '1' },
    }));
    // QStorage can acknowledge a PUT it never stores.
    const record = await this.headFile(recordPath);
    if (record?.size !== 0 || String(record.remoteMtime) !== mtime) {
      throw new Error('QStorage could not confirm the deletion record. The original was kept.');
    }
    if (await recheck()) await this.deleteRemote(vaultPath);
  }

  /**
   * Permanently remove expired copies using exact keys inside this vault's
   * trash. With recordsOnly, only deletion records (never an empty file's copy).
   */
  async pruneRemoteTrash(cutoff: number, shouldPrune: () => boolean, recordsOnly = false): Promise<void> {
    const prefix = this.getS3Key('.trash/');
    const client = this.getClient();
    const isExpired = (date: Date | undefined) => date !== undefined && date.getTime() < cutoff;

    // Finish pagination before deleting objects from the listing.
    for (const object of await this.listRemoteFilesRaw(prefix)) {
      if (!shouldPrune()) return;
      const Key = object.key;
      if (!Key.startsWith(prefix) || !isExpired(object.lastModified) || (recordsOnly && object.size !== 0)) continue;
      try {
        // Another device may have replaced this trash copy since the listing.
        const current = await client.send(new HeadObjectCommand({ Bucket: this.bucketName, Key }));
        if (!shouldPrune()) return;
        const isRecord = current.ContentLength === 0 && current.Metadata?.[DELETION_RECORD] === '1';
        if (isExpired(current.LastModified) && (!recordsOnly || isRecord)) {
          await client.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key }));
        }
      } catch (error) {
        logger.warn(`QStorage trash cleanup failed for ${Key}:`, error);
      }
    }
  }

  /**
   * Get remote file metadata without downloading content.
   * SYNC-10: Retrieves mtime, size, and etag via HeadObject
   */
  async headFile(vaultPath: string): Promise<HeadResult | null> {
    const response = await this.headObject(this.getS3Key(vaultPath));
    if (!response) return null;
    return {
      remoteMtime: resolveRemoteMtime(response.Metadata, response.LastModified),
      lastModified: response.LastModified,
      size: response.ContentLength || 0,
      etag: response.ETag || '',
      uploadId: response.Metadata?.['upload-id'],
      deletionRecord: response.Metadata?.['deletion-record'] === '1',
    };
  }

  private async headObject(Key: string) {
    try {
      return await this.getClient().send(new HeadObjectCommand({ Bucket: this.bucketName, Key }));
    } catch (error: any) {
      // Return null if file doesn't exist (404/NoSuchKey)
      if (
        error.name === 'NoSuchKey' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      // Obsidian on Android cannot read a HEAD error response: a 404 arrives as
      // "IOException Stream closed" (measured 2026-11-28, Obsidian 1.15.1).
      // Confirm absence with a listing before calling the file missing, so a
      // real network failure is never mistaken for "deleted".
      if (error.name === 'NetworkError' && (await this.confirmedAbsent(Key))) {
        return null;
      }
      throw error;
    }
  }

  /** True only if a listing succeeds and does not contain the key. */
  private async confirmedAbsent(key: string): Promise<boolean> {
    try {
      const response = await this.getClient().send(new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: key,
        MaxKeys: 10,
      }));
      return !(response.Contents ?? []).some(o => o.Key === key);
    } catch {
      return false;
    }
  }

  /**
   * List remote files with pagination support.
   * Returns relative vault paths (bucket prefix stripped).
   */
  async listRemoteFiles(prefix?: string, shouldStop?: () => boolean): Promise<RemoteFileInfo[]> {
    const client = this.getClient();
    const files: RemoteFileInfo[] = [];
    let continuationToken: string | undefined;

    // Construct full prefix (bucket prefix + optional additional prefix)
    const fullPrefix = prefix
      ? `${this.bucketPrefix}${prefix}`
      : this.bucketPrefix;

    do {
      if (shouldStop?.()) break;
      const command = new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: fullPrefix,
        ContinuationToken: continuationToken,
      });

      const response = await client.send(command);

      if (response.Contents) {
        for (const object of response.Contents) {
          if (!object.Key) continue;

          // Strip bucket prefix to get relative vault path
          const relativeKey = this.bucketPrefix
            ? object.Key.slice(this.bucketPrefix.length)
            : object.Key;

          files.push({
            key: relativeKey,
            size: object.Size || 0,
            lastModified: object.LastModified || new Date(0),
            etag: object.ETag,
          });
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return files;
  }

  /**
   * Copy object from one S3 key to another within the same bucket.
   * Used for prefix migration.
   *
   * @param sourceKey - Full S3 key (with prefix) for source object
   * @param destKey - Full S3 key (with prefix) for destination object
   */
  async copyObject(sourceKey: string, destKey: string): Promise<{ size: number; remoteMtime: number }> {
    const client = this.getClient();

    // The copy gets a new LastModified. Objects without x-amz-meta-mtime
    // (uploaded by other tools) would then look newly changed, so stamp the
    // source's effective mtime onto the copy.
    const head = await client.send(new HeadObjectCommand({ Bucket: this.bucketName, Key: sourceKey }));
    const remoteMtime = resolveRemoteMtime(head.Metadata, head.LastModified);
    const metadata = {
      ...(head.Metadata ?? {}),
      mtime: String(remoteMtime),
    };

    if (canCopyServerSide(sourceKey)) {
      await client.send(new CopyObjectCommand({
        Bucket: this.bucketName,
        CopySource: `${this.bucketName}/${sourceKey}`,
        MetadataDirective: 'REPLACE',
        Metadata: metadata,
        ContentType: head.ContentType,
        Key: destKey,
      }));
      return { size: head.ContentLength ?? 0, remoteMtime };
    }

    const source = await this.getObject(sourceKey, undefined, head);
    if (!source.Body) {
      throw new Error(`No body returned for ${sourceKey}`);
    }
    const body = await source.Body.transformToByteArray();
    await client.send(new PutObjectCommand({
      Bucket: this.bucketName,
      Key: destKey,
      Body: body,
      ContentType: source.ContentType,
      Metadata: metadata,
    }));
    return { size: body.byteLength, remoteMtime };
  }

  /**
   * List remote files with raw S3 keys (without stripping prefix).
   * Used for migration to list files under old prefix.
   *
   * @param prefix - S3 prefix to list (full prefix, not relative vault path)
   * @returns Array of objects with raw S3 keys and sizes
   */
  async listRemoteFilesRaw(prefix: string): Promise<Array<{ key: string; size: number; lastModified?: Date; etag?: string }>> {
    const client = this.getClient();
    const files: Array<{ key: string; size: number; lastModified?: Date; etag?: string }> = [];
    let continuationToken: string | undefined;

    do {
      const command = new ListObjectsV2Command({
        Bucket: this.bucketName,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      });

      const response = await client.send(command);

      if (response.Contents) {
        for (const object of response.Contents) {
          if (!object.Key) continue;

          files.push({
            key: object.Key,
            size: object.Size || 0,
            lastModified: object.LastModified,
            etag: object.ETag,
          });
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return files;
  }

  /**
   * Execute tasks with a concurrency limit (SYNC-14, default 3).
   * Rejects with the first error; workers stop taking new tasks after it.
   * Callers that need per-task error isolation catch inside the task.
   */
  async executeWithConcurrency<T>(
    tasks: Array<() => Promise<T>>,
    limit: number = DEFAULT_CONCURRENCY_LIMIT
  ): Promise<T[]> {
    const results: T[] = new Array(tasks.length);
    let next = 0;
    let failed = false;

    const worker = async () => {
      while (!failed && next < tasks.length) {
        const index = next++;
        try {
          results[index] = await tasks[index]();
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };

    const workerCount = Math.min(Math.max(1, limit), tasks.length);
    await Promise.all(Array.from({ length: workerCount }, worker));
    return results;
  }
}
