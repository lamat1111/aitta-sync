import { S3Client, ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { classifyS3Error } from './error-handler';
import { WRITE_TEST_KEY } from './sync-analyzer';
import { ObsidianHttpHandler } from './obsidian-http-handler';
import { logger } from './logger';

const QSTORAGE_ENDPOINT = 'https://qstorage.quilibrium.com';
const QSTORAGE_REGION = 'q-world-1';

export interface QStorageCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Normalize a bucket prefix: trimmed, no leading slash, exactly one trailing
 * slash ("vault" -> "vault/"), or '' for the bucket root. Without this,
 * "vault" + "note.md" became the key "vaultnote.md".
 */
export function normalizeBucketPrefix(prefix: string): string {
  const trimmed = (prefix || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '' ? '' : `${trimmed}/`;
}

interface TestConnectionParams {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  bucketPrefix: string;
}

interface TestConnectionResult {
  success: boolean;
  message: string;
}

/**
 * Create a configured S3Client for QStorage
 */
export function createQStorageClient(params: QStorageCredentials): S3Client {
  return new S3Client({
    endpoint: QSTORAGE_ENDPOINT,
    region: QSTORAGE_REGION,
    credentials: {
      accessKeyId: params.accessKeyId,
      secretAccessKey: params.secretAccessKey,
    },
    // QStorage requires path-style URLs (confirmed via API testing)
    forcePathStyle: true,
    // Obsidian's requestUrl: works on mobile and is not subject to CORS.
    requestHandler: new ObsidianHttpHandler() as any,
  });
}

/**
 * Test connection to QStorage with specific error messages
 */
export async function testConnection(
  params: TestConnectionParams
): Promise<TestConnectionResult> {
  const client = createQStorageClient({
    accessKeyId: params.accessKeyId.trim(),
    secretAccessKey: params.secretAccessKey.trim(),
  });

  try {
    // Use ListObjectsV2 to test bucket access
    const command = new ListObjectsV2Command({
      Bucket: params.bucketName.trim(),
      Prefix: normalizeBucketPrefix(params.bucketPrefix),
      MaxKeys: 1,
    });

    await client.send(command);

    // Reading is not enough: also check that uploads work (permissions,
    // and the upload path through this platform's networking).
    const probeKey = `${normalizeBucketPrefix(params.bucketPrefix)}${WRITE_TEST_KEY}`;
    try {
      await client.send(new PutObjectCommand({
        Bucket: params.bucketName.trim(),
        Key: probeKey,
        Body: new TextEncoder().encode('write test, safe to delete'),
        Metadata: { mtime: String(Date.now()) },
      }));
      await client.send(new DeleteObjectCommand({ Bucket: params.bucketName.trim(), Key: probeKey }));
    } catch (error: any) {
      logger.error('Test Connection upload check failed:', error);
      return {
        success: false,
        message: `Bucket '${params.bucketName}' is readable, but uploading failed: ${classifyS3Error(error).message}`,
      };
    }

    return {
      success: true,
      message: `Connected successfully! Bucket '${params.bucketName}' is readable and writable.`,
    };
  } catch (error: any) {
    // Parse error and return specific messages
    const errorName = error.name || '';
    const errorCode = error.code || '';
    const statusCode = error.$metadata?.httpStatusCode;
    const codes = [errorName, errorCode, error.Code];

    if (codes.includes('InvalidAccessKeyId')) {
      return {
        success: false,
        message: 'QStorage does not recognize the Access Key ID (InvalidAccessKeyId). Check that the key is active in QConsole.',
      };
    }
    if (codes.includes('SignatureDoesNotMatch')) {
      return {
        success: false,
        message: 'QStorage rejected the request signature (SignatureDoesNotMatch). Check that the Secret Access Key belongs to this Access Key ID.',
      };
    }
    if (statusCode === 403 || codes.includes('AccessDenied')) {
      return {
        success: false,
        message: 'QStorage denied access while listing the bucket (HTTP 403). Check that this key can list the configured bucket and prefix.',
      };
    }

    // Bucket not found
    if (
      errorName === 'NoSuchBucket' ||
      errorName === 'NotFound' ||
      errorCode === 'NoSuchBucket' ||
      errorCode === 'NotFound' ||
      statusCode === 404
    ) {
      return {
        success: false,
        message: `Bucket '${params.bucketName}' not found. Please check the bucket name or create it in QConsole.`,
      };
    }

    // Network errors
    if (
      errorName.includes('NetworkError') ||
      errorCode === 'ENOTFOUND' ||
      errorCode === 'ECONNREFUSED' ||
      errorCode === 'NetworkingError'
    ) {
      return {
        success: false,
        message: 'Network error. Please check your internet connection.',
      };
    }

    // Generic error with message
    return {
      success: false,
      message: `Connection failed: ${error.message || 'Unknown error'}`,
    };
  } finally {
    // Clean up client
    client.destroy();
  }
}
