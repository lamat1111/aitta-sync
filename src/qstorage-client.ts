import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';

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

    return {
      success: true,
      message: `Connected successfully! Bucket '${params.bucketName}' is accessible.`,
    };
  } catch (error: any) {
    // Parse error and return specific messages
    const errorName = error.name || '';
    const errorCode = error.code || '';
    const statusCode = error.$metadata?.httpStatusCode;

    // Invalid credentials
    if (
      errorName === 'InvalidAccessKeyId' ||
      errorName === 'SignatureDoesNotMatch' ||
      errorCode === 'InvalidAccessKeyId' ||
      errorCode === 'SignatureDoesNotMatch' ||
      statusCode === 403
    ) {
      return {
        success: false,
        message: 'Invalid credentials. Please check your Access Key ID and Secret Access Key.',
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
