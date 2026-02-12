import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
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
  forcePathStyle: true,  // Try path-style URLs
  logger: console,  // Enable logging
});

async function testSimpleUpload() {
  try {
    console.log('Attempting simple upload...');

    const command = new PutObjectCommand({
      Bucket: process.env.QSTORAGE_TEST_BUCKET,
      Key: 'test-simple.txt',
      Body: 'Hello QStorage!',
    });

    const response = await s3Client.send(command);
    console.log('✓ Upload successful!');
    console.log('Response:', JSON.stringify(response, null, 2));
  } catch (error) {
    console.error('✗ Upload failed');
    console.error('Error:', error);
    console.error('Metadata:', error.$metadata);
    if (error.$response) {
      console.error('Response body:', await error.$response.body.transformToString());
    }
  }
}

testSimpleUpload();
