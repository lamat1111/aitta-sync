/**
 * QStorage API Test Script
 *
 * Tests critical QStorage features before implementation:
 * 1. Basic connectivity and authentication
 * 2. Bucket operations (list, create if needed)
 * 3. Upload file with custom metadata (mtime)
 * 4. Retrieve file metadata without downloading (HeadObject)
 * 5. Download file
 * 6. Delete file
 * 7. Multipart upload for large files
 * 8. Rate limiting behavior
 *
 * Prerequisites:
 * - npm install @aws-sdk/client-s3
 * - Create .env file with QStorage credentials (see .env.example)
 */

import { S3Client, ListBucketsCommand, CreateBucketCommand, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand } from '@aws-sdk/client-s3';
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { config } from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load .env file from parent directory
config({ path: join(__dirname, '..', '.env') });

// Load credentials from environment or config
const CREDENTIALS = {
  accessKeyId: process.env.QSTORAGE_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.QSTORAGE_SECRET_ACCESS_KEY || '',
  accountId: process.env.QSTORAGE_ACCOUNT_ID || '',
};

const BUCKET_NAME = process.env.QSTORAGE_TEST_BUCKET || 'obsidian-test-bucket';
const ENDPOINT = 'https://qstorage.quilibrium.com';
const REGION = 'q-world-1';

// Test file paths
const TEST_FILE_SMALL = join(__dirname, 'test-small.txt');
const TEST_FILE_LARGE = join(__dirname, 'test-large.bin');
const DOWNLOAD_FILE = join(__dirname, 'test-download.txt');

// Colors for console output
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

function log(message, color = 'reset') {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

function logTest(testName) {
  console.log(`\n${colors.cyan}━━━ ${testName} ━━━${colors.reset}`);
}

function logSuccess(message) {
  log(`✓ ${message}`, 'green');
}

function logError(message) {
  log(`✗ ${message}`, 'red');
}

function logWarning(message) {
  log(`⚠ ${message}`, 'yellow');
}

// Initialize S3 client
const s3Client = new S3Client({
  endpoint: ENDPOINT,
  region: REGION,
  credentials: {
    accessKeyId: CREDENTIALS.accessKeyId,
    secretAccessKey: CREDENTIALS.secretAccessKey,
  },
  // QStorage requires path-style URLs
  forcePathStyle: true,
});

// Test 1: Verify credentials and connectivity
async function testConnectivity() {
  logTest('Test 1: Connectivity & Authentication');

  try {
    const command = new ListBucketsCommand({});
    const response = await s3Client.send(command);

    logSuccess(`Connected to QStorage successfully`);
    logSuccess(`Found ${response.Buckets?.length || 0} buckets`);

    if (response.Buckets && response.Buckets.length > 0) {
      console.log('  Buckets:', response.Buckets.map(b => b.Name).join(', '));
    }

    return true;
  } catch (error) {
    logError(`Connection failed: ${error.message}`);
    console.error(error);
    return false;
  }
}

// Test 2: Create test bucket if it doesn't exist
async function ensureTestBucket() {
  logTest('Test 2: Bucket Operations');

  try {
    const listCommand = new ListBucketsCommand({});
    const listResponse = await s3Client.send(listCommand);

    const bucketExists = listResponse.Buckets?.some(b => b.Name === BUCKET_NAME);

    if (bucketExists) {
      logSuccess(`Test bucket "${BUCKET_NAME}" already exists`);
      return true;
    }

    logWarning(`Test bucket "${BUCKET_NAME}" does not exist`);
    console.log(`  Please create the bucket manually in QConsole or update QSTORAGE_TEST_BUCKET env variable`);
    console.log(`  Skipping bucket creation test (may not be supported)`);

    return false;
  } catch (error) {
    logError(`Bucket check failed: ${error.message}`);
    return false;
  }
}

// Test 3: Upload file with custom metadata (mtime)
async function testUploadWithMetadata() {
  logTest('Test 3: Upload with Custom Metadata (mtime)');

  // Create test file
  const testContent = `QStorage Test File\nCreated at: ${new Date().toISOString()}\nTest data: ${Math.random()}`;
  writeFileSync(TEST_FILE_SMALL, testContent);

  const fileStats = { mtime: Date.now() };
  const objectKey = 'test-files/test-with-metadata.txt';

  try {
    const command = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
      Body: readFileSync(TEST_FILE_SMALL),
      Metadata: {
        mtime: fileStats.mtime.toString(),
        testField: 'test-value',
      },
    });

    const response = await s3Client.send(command);

    logSuccess(`File uploaded successfully with metadata`);
    console.log(`  ETag: ${response.ETag}`);
    console.log(`  Key: ${objectKey}`);
    console.log(`  Metadata: mtime=${fileStats.mtime}`);

    return { objectKey, mtime: fileStats.mtime };
  } catch (error) {
    logError(`Upload with metadata failed: ${error.message}`);
    console.error(error);
    return null;
  }
}

// Test 4: Retrieve metadata without downloading (HeadObject)
async function testHeadObject(objectKey, expectedMtime) {
  logTest('Test 4: Retrieve Metadata (HeadObject)');

  try {
    const command = new HeadObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    const response = await s3Client.send(command);

    logSuccess(`Metadata retrieved successfully`);
    console.log(`  Content-Length: ${response.ContentLength} bytes`);
    console.log(`  Last-Modified: ${response.LastModified}`);
    console.log(`  ETag: ${response.ETag}`);

    if (response.Metadata) {
      console.log(`  Custom Metadata:`, response.Metadata);

      if (response.Metadata.mtime) {
        const retrievedMtime = parseInt(response.Metadata.mtime, 10);
        if (retrievedMtime === expectedMtime) {
          logSuccess(`✓ Custom mtime metadata verified: ${retrievedMtime}`);
        } else {
          logWarning(`⚠ Mtime mismatch: expected ${expectedMtime}, got ${retrievedMtime}`);
        }
      } else {
        logError(`✗ Custom metadata 'mtime' not found in response`);
        logWarning(`QStorage may not support custom S3 metadata headers`);
      }
    } else {
      logWarning(`No custom metadata returned`);
      logWarning(`QStorage may not support x-amz-meta-* headers`);
    }

    return response.Metadata?.mtime ? true : false;
  } catch (error) {
    logError(`HeadObject failed: ${error.message}`);
    console.error(error);
    return false;
  }
}

// Test 5: Download file
async function testDownload(objectKey) {
  logTest('Test 5: Download File');

  try {
    const command = new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    const response = await s3Client.send(command);

    // Convert stream to buffer
    const chunks = [];
    for await (const chunk of response.Body) {
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);

    writeFileSync(DOWNLOAD_FILE, buffer);

    logSuccess(`File downloaded successfully`);
    console.log(`  Downloaded to: ${DOWNLOAD_FILE}`);
    console.log(`  Size: ${buffer.length} bytes`);

    return true;
  } catch (error) {
    logError(`Download failed: ${error.message}`);
    console.error(error);
    return false;
  }
}

// Test 6: Delete file
async function testDelete(objectKey) {
  logTest('Test 6: Delete File');

  try {
    const command = new DeleteObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    await s3Client.send(command);

    logSuccess(`File deleted successfully`);
    console.log(`  Key: ${objectKey}`);

    return true;
  } catch (error) {
    logError(`Delete failed: ${error.message}`);
    console.error(error);
    return false;
  }
}

// Test 7: Multipart upload
async function testMultipartUpload() {
  logTest('Test 7: Multipart Upload (Large File)');

  // Create a 10MB test file
  const fileSize = 10 * 1024 * 1024; // 10 MB
  const buffer = Buffer.alloc(fileSize);
  buffer.fill('A');
  writeFileSync(TEST_FILE_LARGE, buffer);

  const objectKey = 'test-files/test-large-multipart.bin';
  const partSize = 5 * 1024 * 1024; // 5 MB parts

  try {
    // Step 1: Initiate multipart upload
    const createCommand = new CreateMultipartUploadCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
      Metadata: {
        mtime: Date.now().toString(),
      },
    });

    const { UploadId } = await s3Client.send(createCommand);
    logSuccess(`Multipart upload initiated: ${UploadId}`);

    // Step 2: Upload parts
    const fileBuffer = readFileSync(TEST_FILE_LARGE);
    const numParts = Math.ceil(fileBuffer.length / partSize);
    const uploadedParts = [];

    for (let i = 0; i < numParts; i++) {
      const start = i * partSize;
      const end = Math.min(start + partSize, fileBuffer.length);
      const partBuffer = fileBuffer.slice(start, end);

      const uploadPartCommand = new UploadPartCommand({
        Bucket: BUCKET_NAME,
        Key: objectKey,
        UploadId,
        PartNumber: i + 1,
        Body: partBuffer,
      });

      const { ETag } = await s3Client.send(uploadPartCommand);
      uploadedParts.push({ PartNumber: i + 1, ETag });

      console.log(`  Uploaded part ${i + 1}/${numParts} (${partBuffer.length} bytes)`);
    }

    // Step 3: Complete multipart upload
    const completeCommand = new CompleteMultipartUploadCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
      UploadId,
      MultipartUpload: { Parts: uploadedParts },
    });

    const completeResponse = await s3Client.send(completeCommand);

    logSuccess(`Multipart upload completed successfully`);
    console.log(`  Location: ${completeResponse.Location}`);
    console.log(`  ETag: ${completeResponse.ETag}`);

    // Clean up
    await testDelete(objectKey);

    return true;
  } catch (error) {
    logError(`Multipart upload failed: ${error.message}`);
    console.error(error);
    return false;
  }
}

// Test 8: Rate limiting
async function testRateLimiting() {
  logTest('Test 8: Rate Limiting Test');

  logWarning('Sending 50 rapid requests to test rate limits...');

  const numRequests = 50;
  const results = {
    success: 0,
    rateLimited: 0,
    errors: 0,
  };

  const startTime = Date.now();

  for (let i = 0; i < numRequests; i++) {
    try {
      const command = new ListBucketsCommand({});
      await s3Client.send(command);
      results.success++;
    } catch (error) {
      if (error.name === 'TooManyRequestsException' || error.$metadata?.httpStatusCode === 429) {
        results.rateLimited++;
      } else {
        results.errors++;
      }
    }
  }

  const duration = Date.now() - startTime;
  const rps = (numRequests / (duration / 1000)).toFixed(2);

  console.log(`  Completed ${numRequests} requests in ${duration}ms (${rps} req/s)`);
  console.log(`  Success: ${results.success}`);
  console.log(`  Rate limited (429): ${results.rateLimited}`);
  console.log(`  Other errors: ${results.errors}`);

  if (results.rateLimited > 0) {
    logWarning(`QStorage has rate limits - implement client-side throttling`);
  } else {
    logSuccess(`No rate limiting detected at ${rps} req/s`);
  }

  return true;
}

// Main test runner
async function runTests() {
  console.log('\n' + '='.repeat(60));
  log('QStorage API Test Suite', 'cyan');
  console.log('='.repeat(60));

  // Check credentials
  if (!CREDENTIALS.accessKeyId || !CREDENTIALS.secretAccessKey) {
    logError('Missing QStorage credentials!');
    console.log('Please set environment variables:');
    console.log('  QSTORAGE_ACCESS_KEY_ID');
    console.log('  QSTORAGE_SECRET_ACCESS_KEY');
    console.log('  QSTORAGE_ACCOUNT_ID (optional)');
    console.log('  QSTORAGE_TEST_BUCKET (optional, default: obsidian-test-bucket)');
    process.exit(1);
  }

  console.log(`\nConfiguration:`);
  console.log(`  Endpoint: ${ENDPOINT}`);
  console.log(`  Region: ${REGION}`);
  console.log(`  Bucket: ${BUCKET_NAME}`);
  console.log(`  Access Key: ${CREDENTIALS.accessKeyId.substring(0, 8)}...`);

  const results = [];

  // Run tests sequentially
  results.push(['Connectivity', await testConnectivity()]);

  const bucketExists = await ensureTestBucket();
  results.push(['Bucket Check', bucketExists]);

  if (!bucketExists) {
    logError('\nCannot continue without test bucket. Please create it in QConsole.');
    process.exit(1);
  }

  const uploadResult = await testUploadWithMetadata();
  results.push(['Upload with Metadata', uploadResult !== null]);

  if (uploadResult) {
    const metadataSupported = await testHeadObject(uploadResult.objectKey, uploadResult.mtime);
    results.push(['Custom Metadata Support', metadataSupported]);

    results.push(['Download', await testDownload(uploadResult.objectKey)]);
    results.push(['Delete', await testDelete(uploadResult.objectKey)]);
  }

  results.push(['Multipart Upload', await testMultipartUpload()]);
  results.push(['Rate Limiting', await testRateLimiting()]);

  // Summary
  console.log('\n' + '='.repeat(60));
  log('Test Summary', 'cyan');
  console.log('='.repeat(60));

  results.forEach(([name, passed]) => {
    const status = passed ? '✓' : '✗';
    const color = passed ? 'green' : 'red';
    log(`${status} ${name}`, color);
  });

  const passedCount = results.filter(([, p]) => p).length;
  const totalCount = results.length;

  console.log('\n' + '='.repeat(60));
  if (passedCount === totalCount) {
    logSuccess(`All ${totalCount} tests passed!`);
  } else {
    logWarning(`${passedCount}/${totalCount} tests passed`);
  }
  console.log('='.repeat(60) + '\n');
}

// Run tests
runTests().catch(error => {
  logError(`Fatal error: ${error.message}`);
  console.error(error);
  process.exit(1);
});
