import { S3Client, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { config } from 'dotenv';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

config({ path: join(__dirname, '..', '.env') });

const s3Client = new S3Client({
  endpoint: 'https://qstorage.quilibrium.com',
  region: 'q-world-1',
  credentials: {
    accessKeyId: process.env.QSTORAGE_ACCESS_KEY_ID,
    secretAccessKey: process.env.QSTORAGE_SECRET_ACCESS_KEY,
  },
  forcePathStyle: true,
});

async function testCustomMetadata() {
  const bucket = process.env.QSTORAGE_TEST_BUCKET;
  const key = 'test-metadata.txt';
  const testMtime = Date.now();

  console.log('\n=== Test: Custom Metadata (x-amz-meta-mtime) ===\n');

  try {
    // 1. Upload with custom metadata
    console.log('1. Uploading file with custom metadata...');
    const putCommand = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: 'Test file with metadata',
      Metadata: {
        mtime: testMtime.toString(),
        testField: 'test-value',
      },
    });

    const putResponse = await s3Client.send(putCommand);
    console.log('   ✓ Upload successful');
    console.log('   ETag:', putResponse.ETag);

    // 2. Retrieve metadata without downloading
    console.log('\n2. Retrieving metadata with HeadObject...');
    const headCommand = new HeadObjectCommand({
      Bucket: bucket,
      Key: key,
    });

    const headResponse = await s3Client.send(headCommand);
    console.log('   ✓ Metadata retrieved');
    console.log('   Content-Length:', headResponse.ContentLength);
    console.log('   Last-Modified:', headResponse.LastModified);
    console.log('   Custom Metadata:', headResponse.Metadata);

    // 3. Verify custom metadata
    if (headResponse.Metadata && headResponse.Metadata.mtime) {
      const retrievedMtime = parseInt(headResponse.Metadata.mtime, 10);
      if (retrievedMtime === testMtime) {
        console.log('\n   ✅ SUCCESS: Custom metadata verified!');
        console.log('   Uploaded mtime:', testMtime);
        console.log('   Retrieved mtime:', retrievedMtime);
      } else {
        console.log('\n   ❌ FAIL: Mtime mismatch');
        console.log('   Expected:', testMtime);
        console.log('   Got:', retrievedMtime);
      }
    } else {
      console.log('\n   ❌ FAIL: Custom metadata not found');
      console.log('   QStorage may not support x-amz-meta-* headers');
    }

    // 4. Cleanup
    console.log('\n3. Cleaning up...');
    const deleteCommand = new DeleteObjectCommand({
      Bucket: bucket,
      Key: key,
    });
    await s3Client.send(deleteCommand);
    console.log('   ✓ Test file deleted');

  } catch (error) {
    console.error('\n✗ Error:', error.message);
    console.error('HTTP Status:', error.$metadata?.httpStatusCode);
  }
}

testCustomMetadata();
