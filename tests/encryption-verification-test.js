/**
 * QStorage Encryption Verification Test
 *
 * CRITICAL TEST: Verify that QStorage encryption is transparent to authenticated clients.
 *
 * This test explicitly verifies:
 * 1. Upload a file with known content and custom metadata (mtime)
 * 2. Read back the metadata using HeadObject (can we read metadata from encrypted storage?)
 * 3. Download the file using GetObject (can we download and decrypt automatically?)
 * 4. Verify the content matches exactly what was uploaded (decryption is automatic)
 * 5. Verify the metadata matches exactly what was set (metadata survives encryption)
 *
 * If this test passes, QStorage encryption is transparent and we can proceed with our sync design.
 * If it fails, we need to rethink our architecture and handle encryption client-side.
 *
 * Prerequisites:
 * - npm install @aws-sdk/client-s3
 * - Create .env file with QStorage credentials
 */

import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { writeFileSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { config } from 'dotenv';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load .env file from parent directory
config({ path: join(__dirname, '..', '.env') });

// Load credentials
const CREDENTIALS = {
  accessKeyId: process.env.QSTORAGE_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.QSTORAGE_SECRET_ACCESS_KEY || '',
};

const BUCKET_NAME = process.env.QSTORAGE_TEST_BUCKET || 'obsidian-test-bucket';
const ENDPOINT = 'https://qstorage.quilibrium.com';
const REGION = 'q-world-1';

// Test file paths
const UPLOAD_FILE = join(__dirname, 'encryption-test-upload.txt');
const DOWNLOAD_FILE = join(__dirname, 'encryption-test-download.txt');

// Colors
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
};

function log(message, color = 'reset') {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

function logSuccess(message) {
  log(`✓ ${message}`, 'green');
}

function logError(message) {
  log(`✗ ${message}`, 'red');
}

function logInfo(message) {
  log(`ℹ ${message}`, 'cyan');
}

// Initialize S3 client
const s3Client = new S3Client({
  endpoint: ENDPOINT,
  region: REGION,
  credentials: {
    accessKeyId: CREDENTIALS.accessKeyId,
    secretAccessKey: CREDENTIALS.secretAccessKey,
  },
  forcePathStyle: true,
});

/**
 * Main encryption verification test
 */
async function runEncryptionTest() {
  console.log('\n' + '='.repeat(70));
  log('QStorage Encryption Verification Test', 'cyan');
  log('Testing if encryption is transparent to authenticated clients', 'cyan');
  console.log('='.repeat(70) + '\n');

  // Check credentials
  if (!CREDENTIALS.accessKeyId || !CREDENTIALS.secretAccessKey) {
    logError('Missing QStorage credentials!');
    console.log('Set QSTORAGE_ACCESS_KEY_ID and QSTORAGE_SECRET_ACCESS_KEY in .env');
    process.exit(1);
  }

  logInfo(`Testing with bucket: ${BUCKET_NAME}`);
  logInfo(`Endpoint: ${ENDPOINT}`);
  logInfo(`Region: ${REGION}\n`);

  // Generate test data
  const testContent = `Encryption Test File
Created: ${new Date().toISOString()}
Random data: ${crypto.randomBytes(32).toString('hex')}

This file tests QStorage's encryption behavior.
If you can read this after uploading to QStorage,
encryption is transparent to authenticated clients.
`;

  const testMtime = Date.now();
  const testMetadata = {
    mtime: testMtime.toString(),
    testfield: 'encryption-verification',
    hash: crypto.createHash('md5').update(testContent).digest('hex'),
  };

  const objectKey = 'encryption-test/verification-file.txt';

  writeFileSync(UPLOAD_FILE, testContent);
  logInfo(`Created test file: ${UPLOAD_FILE}`);
  logInfo(`File size: ${Buffer.byteLength(testContent)} bytes`);
  logInfo(`Content MD5: ${testMetadata.hash}\n`);

  let testsPassed = 0;
  let testsFailed = 0;

  // TEST 1: Upload with metadata
  console.log(`${colors.bold}TEST 1: Upload file with custom metadata${colors.reset}`);
  try {
    const uploadCommand = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
      Body: readFileSync(UPLOAD_FILE),
      Metadata: testMetadata,
    });

    const uploadResponse = await s3Client.send(uploadCommand);
    logSuccess('File uploaded successfully');
    console.log(`  ETag: ${uploadResponse.ETag}`);
    console.log(`  Key: ${objectKey}`);
    console.log(`  Metadata: mtime=${testMtime}, hash=${testMetadata.hash}`);
    testsPassed++;
  } catch (error) {
    logError(`Upload failed: ${error.message}`);
    console.error(error);
    testsFailed++;
    process.exit(1);
  }

  // TEST 2: Read metadata without downloading (HeadObject)
  console.log(`\n${colors.bold}TEST 2: Retrieve metadata from encrypted storage${colors.reset}`);
  let retrievedMetadata = null;
  try {
    const headCommand = new HeadObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    const headResponse = await s3Client.send(headCommand);
    retrievedMetadata = headResponse.Metadata;

    logSuccess('Metadata retrieved successfully from QStorage');
    console.log(`  Content-Length: ${headResponse.ContentLength} bytes`);
    console.log(`  Last-Modified: ${headResponse.LastModified}`);
    console.log(`  Custom Metadata:`, retrievedMetadata);

    // Verify metadata matches
    if (retrievedMetadata.mtime === testMtime.toString()) {
      logSuccess(`✓ mtime metadata matches: ${retrievedMetadata.mtime}`);
    } else {
      logError(`✗ mtime mismatch: expected ${testMtime}, got ${retrievedMetadata.mtime}`);
      testsFailed++;
    }

    if (retrievedMetadata.hash === testMetadata.hash) {
      logSuccess(`✓ hash metadata matches: ${retrievedMetadata.hash}`);
    } else {
      logError(`✗ hash mismatch: expected ${testMetadata.hash}, got ${retrievedMetadata.hash}`);
      testsFailed++;
    }

    testsPassed++;
  } catch (error) {
    logError(`HeadObject failed: ${error.message}`);
    console.error(error);
    testsFailed++;
  }

  // TEST 3: Download and verify content
  console.log(`\n${colors.bold}TEST 3: Download file and verify content decryption${colors.reset}`);
  try {
    const getCommand = new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    const getResponse = await s3Client.send(getCommand);

    // Convert stream to buffer
    const chunks = [];
    for await (const chunk of getResponse.Body) {
      chunks.push(chunk);
    }
    const downloadedBuffer = Buffer.concat(chunks);
    const downloadedContent = downloadedBuffer.toString('utf-8');

    writeFileSync(DOWNLOAD_FILE, downloadedBuffer);

    logSuccess('File downloaded successfully from QStorage');
    console.log(`  Downloaded to: ${DOWNLOAD_FILE}`);
    console.log(`  Downloaded size: ${downloadedBuffer.length} bytes`);

    // Verify content matches exactly
    if (downloadedContent === testContent) {
      logSuccess('✓ Downloaded content EXACTLY MATCHES uploaded content');
      logSuccess('✓ QStorage encryption is TRANSPARENT - automatic decryption works!');
      testsPassed++;
    } else {
      logError('✗ Downloaded content DOES NOT MATCH uploaded content');
      logError('✗ QStorage encryption may NOT be transparent');
      console.log('\nExpected content:');
      console.log(testContent);
      console.log('\nActual content:');
      console.log(downloadedContent);
      testsFailed++;
    }

    // Verify MD5 hash
    const downloadedHash = crypto.createHash('md5').update(downloadedContent).digest('hex');
    if (downloadedHash === testMetadata.hash) {
      logSuccess(`✓ MD5 hash matches: ${downloadedHash}`);
    } else {
      logError(`✗ MD5 mismatch: expected ${testMetadata.hash}, got ${downloadedHash}`);
      testsFailed++;
    }

  } catch (error) {
    logError(`Download failed: ${error.message}`);
    console.error(error);
    testsFailed++;
  }

  // TEST 4: Verify metadata from downloaded file
  console.log(`\n${colors.bold}TEST 4: Verify metadata accessible on download${colors.reset}`);
  try {
    const getCommand = new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    const getResponse = await s3Client.send(getCommand);
    const downloadMetadata = getResponse.Metadata;

    logSuccess('Metadata available on GetObject response');
    console.log(`  Metadata:`, downloadMetadata);

    if (downloadMetadata && downloadMetadata.mtime === testMtime.toString()) {
      logSuccess('✓ Metadata survives encryption and is available on download');
      testsPassed++;
    } else {
      logError('✗ Metadata not accessible or corrupted');
      testsFailed++;
    }

    // Consume stream to avoid memory leak
    for await (const chunk of getResponse.Body) {
      // Just consume
    }

  } catch (error) {
    logError(`Metadata verification failed: ${error.message}`);
    testsFailed++;
  }

  // Cleanup
  console.log(`\n${colors.bold}Cleanup: Deleting test file${colors.reset}`);
  try {
    const deleteCommand = new DeleteObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
    });

    await s3Client.send(deleteCommand);
    logSuccess(`Test file deleted: ${objectKey}`);
  } catch (error) {
    logError(`Cleanup failed: ${error.message}`);
  }

  // Final summary
  console.log('\n' + '='.repeat(70));
  log('Test Results Summary', 'cyan');
  console.log('='.repeat(70));

  console.log(`\nTests Passed: ${colors.green}${testsPassed}${colors.reset}`);
  console.log(`Tests Failed: ${testsFailed > 0 ? colors.red : colors.green}${testsFailed}${colors.reset}`);

  if (testsFailed === 0 && testsPassed >= 4) {
    console.log(`\n${colors.green}${colors.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    logSuccess('ALL TESTS PASSED! ✓');
    console.log(`${colors.green}${colors.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}\n`);

    log('CONCLUSION:', 'bold');
    logSuccess('QStorage encryption IS TRANSPARENT to authenticated clients');
    logSuccess('Files are automatically decrypted when downloaded with valid credentials');
    logSuccess('Custom metadata (mtime) survives encryption and is accessible');
    logSuccess('Our sync design is VALID - no client-side encryption needed');

    console.log(`\n${colors.cyan}You can proceed with plugin implementation as designed.${colors.reset}`);
    console.log(`${colors.cyan}The sync plugin will work exactly as specified in the PRD.${colors.reset}\n`);
  } else {
    console.log(`\n${colors.red}${colors.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}`);
    logError('SOME TESTS FAILED! ✗');
    console.log(`${colors.red}${colors.bold}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${colors.reset}\n`);

    log('CONCLUSION:', 'bold');
    logError('QStorage encryption behavior UNCLEAR or PROBLEMATIC');
    logError('Our current sync design may NOT work as expected');
    logError('You may need to implement client-side encryption/decryption');

    console.log(`\n${colors.yellow}DO NOT proceed with implementation until this is resolved.${colors.reset}`);
    console.log(`${colors.yellow}Contact QStorage support or review documentation.${colors.reset}\n`);
  }

  console.log('='.repeat(70) + '\n');
}

// Run the test
runEncryptionTest().catch(error => {
  logError(`Fatal error: ${error.message}`);
  console.error(error);
  process.exit(1);
});
