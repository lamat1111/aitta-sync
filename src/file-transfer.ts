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

const MULTIPART_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50MB
const PART_SIZE_BYTES = 5 * 1024 * 1024; // 5MB
const DEFAULT_CONCURRENCY_LIMIT = 3;

interface DownloadResult {
  content: ArrayBuffer;
  remoteMtime: number;
}

interface HeadResult {
  remoteMtime: number;
  size: number;
  etag: string;
}

interface RemoteFileInfo {
  key: string;
  size: number;
  lastModified: Date;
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
    localMtime: number
  ): Promise<void> {
    const client = this.getClient();
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(vaultPath),
      Body: new Uint8Array(content),
      Metadata: {
        mtime: String(localMtime),
      },
    });

    await client.send(command);
  }

  /**
   * Upload file using multipart upload (for files >= 50MB).
   * SYNC-12: Multipart upload with 5MB parts and mtime metadata
   */
  async uploadFileMultipart(
    vaultPath: string,
    content: ArrayBuffer,
    localMtime: number
  ): Promise<void> {
    const client = this.getClient();
    const key = this.getS3Key(vaultPath);
    let uploadId: string | undefined;

    try {
      // Step 1: Create multipart upload with mtime metadata
      const createCommand = new CreateMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: key,
        Metadata: {
          mtime: String(localMtime),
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

      await client.send(completeCommand);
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
          console.error('Failed to abort multipart upload:', abortError);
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
    localMtime: number
  ): Promise<void> {
    if (content.byteLength < MULTIPART_THRESHOLD_BYTES) {
      await this.uploadFile(vaultPath, content, localMtime);
    } else {
      await this.uploadFileMultipart(vaultPath, content, localMtime);
    }
  }

  /**
   * Download file from QStorage.
   * SYNC-06, SYNC-03: Downloads file and extracts mtime from metadata
   */
  async downloadFile(vaultPath: string): Promise<DownloadResult> {
    const client = this.getClient();
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(vaultPath),
    });

    const response = await client.send(command);

    if (!response.Body) {
      throw new Error(`No body returned for file: ${vaultPath}`);
    }

    // Convert body to ArrayBuffer
    const content = await response.Body.transformToByteArray();
    const arrayBuffer = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength
    );

    // Extract mtime from metadata (SYNC-10)
    const remoteMtime = response.Metadata?.mtime
      ? parseInt(response.Metadata.mtime, 10)
      : 0;

    return {
      content: arrayBuffer,
      remoteMtime,
    };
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
   * Get remote file metadata without downloading content.
   * SYNC-10: Retrieves mtime, size, and etag via HeadObject
   */
  async headFile(vaultPath: string): Promise<HeadResult | null> {
    const client = this.getClient();
    const command = new HeadObjectCommand({
      Bucket: this.bucketName,
      Key: this.getS3Key(vaultPath),
    });

    try {
      const response = await client.send(command);

      const remoteMtime = response.Metadata?.mtime
        ? parseInt(response.Metadata.mtime, 10)
        : 0;

      return {
        remoteMtime,
        size: response.ContentLength || 0,
        etag: response.ETag || '',
      };
    } catch (error: any) {
      // Return null if file doesn't exist (404/NoSuchKey)
      if (
        error.name === 'NoSuchKey' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      throw error;
    }
  }

  /**
   * List remote files with pagination support.
   * Returns relative vault paths (bucket prefix stripped).
   */
  async listRemoteFiles(prefix?: string): Promise<RemoteFileInfo[]> {
    const client = this.getClient();
    const files: RemoteFileInfo[] = [];
    let continuationToken: string | undefined;

    // Construct full prefix (bucket prefix + optional additional prefix)
    const fullPrefix = prefix
      ? `${this.bucketPrefix}${prefix}`
      : this.bucketPrefix;

    do {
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
  async copyObject(sourceKey: string, destKey: string): Promise<void> {
    const client = this.getClient();
    const command = new CopyObjectCommand({
      Bucket: this.bucketName,
      CopySource: `${this.bucketName}/${sourceKey}`,
      Key: destKey,
    });

    await client.send(command);
  }

  /**
   * List remote files with raw S3 keys (without stripping prefix).
   * Used for migration to list files under old prefix.
   *
   * @param prefix - S3 prefix to list (full prefix, not relative vault path)
   * @returns Array of objects with raw S3 keys and sizes
   */
  async listRemoteFilesRaw(prefix: string): Promise<Array<{ key: string; size: number }>> {
    const client = this.getClient();
    const files: Array<{ key: string; size: number }> = [];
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
          });
        }
      }

      continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return files;
  }

  /**
   * Execute tasks with concurrency limit.
   * SYNC-14: Limits concurrent operations (default: 3)
   */
  async executeWithConcurrency<T>(
    tasks: Array<() => Promise<T>>,
    limit: number = DEFAULT_CONCURRENCY_LIMIT
  ): Promise<T[]> {
    const results: T[] = [];
    const executing: Set<Promise<void>> = new Set();
    let taskIndex = 0;

    for (const task of tasks) {
      // Create a promise that executes the task and stores the result
      const promise = (async () => {
        const index = taskIndex++;
        const result = await task();
        results[index] = result;
      })();

      // Add to executing set
      executing.add(promise);

      // Remove from set when done
      promise.finally(() => executing.delete(promise));

      // If we've reached the limit, wait for one to complete
      if (executing.size >= limit) {
        await Promise.race(executing);
      }
    }

    // Wait for all remaining tasks to complete
    await Promise.all(executing);

    return results;
  }
}
