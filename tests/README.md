# QStorage API Tests

Pre-implementation tests to verify QStorage capabilities before building the Obsidian plugin.

## What This Tests

1. **Connectivity** - Verify credentials and QStorage endpoint
2. **Bucket Operations** - Check if test bucket exists
3. **Custom Metadata** - Test if `x-amz-meta-mtime` headers work (critical for sync logic)
4. **HeadObject** - Retrieve metadata without downloading
5. **Download** - Verify file retrieval works
6. **Delete** - Verify file deletion works
7. **Multipart Upload** - Test large file uploads (≥50MB)
8. **Rate Limiting** - Discover if QStorage has rate limits

## Setup

1. **Get QStorage credentials** from [QConsole](https://console.quilibrium.com)

2. **Create a test bucket** in QConsole (e.g., `obsidian-test-bucket`)

3. **Create `.env` file** in this directory:
   ```bash
   cp .env.example .env
   ```

4. **Edit `.env`** with your credentials:
   ```env
   QSTORAGE_ACCESS_KEY_ID=ABC123...
   QSTORAGE_SECRET_ACCESS_KEY=xyz789...
   QSTORAGE_ACCOUNT_ID=12345
   QSTORAGE_TEST_BUCKET=obsidian-test-bucket
   ```

5. **Install dependencies**:
   ```bash
   npm install
   ```

## Run Tests

```bash
npm test
```

Or directly:
```bash
node qstorage-test.js
```

## Expected Output

```
━━━ Test 1: Connectivity & Authentication ━━━
✓ Connected to QStorage successfully
✓ Found 3 buckets

━━━ Test 2: Bucket Operations ━━━
✓ Test bucket "obsidian-test-bucket" already exists

━━━ Test 3: Upload with Custom Metadata (mtime) ━━━
✓ File uploaded successfully with metadata
  ETag: "abc123..."
  Key: test-files/test-with-metadata.txt
  Metadata: mtime=1707753600000

━━━ Test 4: Retrieve Metadata (HeadObject) ━━━
✓ Metadata retrieved successfully
✓ Custom mtime metadata verified: 1707753600000

... (more tests)

Test Summary
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓ Connectivity
✓ Bucket Check
✓ Upload with Metadata
✓ Custom Metadata Support
✓ Download
✓ Delete
✓ Multipart Upload
✓ Rate Limiting

All 8 tests passed!
```

## What We're Testing For

### Critical for Plugin Implementation:

**Custom Metadata Support (`x-amz-meta-mtime`)**
- ✅ **If supported:** We can store file modification times in S3 metadata
- ❌ **If NOT supported:** We'll fallback to storing all mtimes in `.sync-metadata.json` only

**Rate Limiting**
- Will discover if QStorage has request rate limits
- If yes, we'll implement client-side throttling in the plugin

**Multipart Upload**
- Verify large file uploads work (needed for attachments, PDFs, videos)
- Confirm mobile compatibility

## Cleanup

The test script automatically cleans up uploaded test files. If tests fail midway, you may need to manually delete:
- `test-files/test-with-metadata.txt`
- `test-files/test-large-multipart.bin`

From your test bucket in QConsole.

## Troubleshooting

**Error: "Missing QStorage credentials"**
- Make sure `.env` file exists and has correct credentials

**Error: "Bucket does not exist"**
- Create the bucket manually in QConsole first
- Update `QSTORAGE_TEST_BUCKET` in `.env` to match your bucket name

**Error: "Access Denied (403)"**
- Check credentials are correct in QConsole
- Verify bucket permissions

**No custom metadata returned**
- QStorage may not support `x-amz-meta-*` headers
- Plugin will use fallback approach (store mtimes in `.sync-metadata.json`)

---

**Last Updated:** 2026-02-12
