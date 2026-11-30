/**
 * Live check against real QStorage: the plugin's real engine, two simulated
 * vaults, one real bucket. Everything happens under a throwaway prefix that is
 * deleted at the end. Credentials come from the repo's .env (never printed).
 *
 *   npm run test:live
 *
 * Needs QSTORAGE_ACCESS_KEY_ID, QSTORAGE_SECRET_ACCESS_KEY and a bucket in
 * QSTORAGE_TEST_BUCKET (or QSTORAGE_BUCKET to override).
 */
import './setup-dom';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createQStorageClient, testConnection } from '../../src/qstorage-client';
import { FakeVault, makeDevice, clock, count, NO_CHANGES } from './fakes';

function loadEnv(path: string) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv(process.env.QSTORAGE_ENV_FILE || '.env');

// Count calls to the requestUrl stand-in: the plugin's client must send every
// request through it (that is what makes it work on mobile).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const obsidianStub: any = require('obsidian');
let requestUrlCalls = 0;
const putContentTypes: Array<string | undefined> = [];
obsidianStub.transport = async (p: any) => {
  requestUrlCalls++;
  if (p.method === 'PUT') putContentTypes.push(p.contentType);
  const res = await fetch(p.url, { method: p.method || 'GET', headers: p.headers, body: p.body });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, headers, arrayBuffer: await res.arrayBuffer() };
};

const bucket = process.env.QSTORAGE_BUCKET || process.env.QSTORAGE_TEST_BUCKET || '';
const client = createQStorageClient({
  accessKeyId: process.env.QSTORAGE_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.QSTORAGE_SECRET_ACCESS_KEY || '',
});
const runId = `aitta-livetest-${Date.now().toString(36)}`;
const prefix = `${runId}/a/`;

// Real S3 timestamps: keep the fake vault clock on wall time, with a margin
// over the 1s mtime tolerance between steps.
const step = async () => { await new Promise(r => setTimeout(r, 1500)); clock.now = Date.now(); };

async function listKeys(p: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const r = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: p, ContinuationToken: token }));
    for (const o of r.Contents ?? []) if (o.Key) keys.push(o.Key);
    token = r.NextContinuationToken;
  } while (token);
  return keys;
}

after(async () => {
  if (!bucket) return;
  const keys = await listKeys(`${runId}/`);
  for (const Key of keys) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
  const left = await listKeys(`${runId}/`);
  console.log(`cleanup: deleted ${keys.length} test objects, ${left.length} left`);
  client.destroy();
});

test('live: QStorage round trip with the real sync engine', async (t) => {
  if (!bucket || !process.env.QSTORAGE_ACCESS_KEY_ID) {
    t.skip('no credentials or bucket configured in .env');
    return;
  }
  clock.now = Date.now();

  await t.test('bucket is reachable through Obsidian requestUrl', async () => {
    const before = requestUrlCalls;
    await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
    assert.equal(requestUrlCalls, before + 1);
  });

  await t.test('Test Connection checks reading and uploading, and leaves nothing behind', async () => {
    const r = await testConnection({
      accessKeyId: process.env.QSTORAGE_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.QSTORAGE_SECRET_ACCESS_KEY || '',
      bucketName: bucket,
      bucketPrefix: prefix,
    });
    assert.equal(r.success, true, r.message);
    assert.match(r.message, /writable/);
    assert.deepEqual(await listKeys(prefix), []);
  });

  await t.test('wrong credentials surface as an auth error, not a crash', async () => {
    const bad = createQStorageClient({ accessKeyId: 'AKIAINVALIDINVALID00', secretAccessKey: 'invalid' });
    await assert.rejects(bad.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 })), (e: any) => {
      assert.ok([401, 403].includes(e.$metadata?.httpStatusCode), `status ${e.$metadata?.httpStatusCode} (${e.name})`);
      return true;
    });
  });

  const va = new FakeVault(), vb = new FakeVault();
  const A = await makeDevice(client as any, va, { bucket, prefix });
  const B = await makeDevice(client as any, vb, { bucket, prefix });
  const run = async (e: typeof A) => { const plan = await e.analyze(); const result = await e.executePlan(plan); await step(); return { plan, result }; };

  await t.test('custom mtime metadata survives upload (x-amz-meta-mtime)', async () => {
    va.edit('Notes/hello world è.md', 'hello');
    va.edit('100% sure.md', 'percent');
    const { result } = await run(A);
    assert.equal(result.uploaded, 2);
    assert.ok(putContentTypes.length > 0 && putContentTypes.every(Boolean), 'uploads pass the signed Content-Type to requestUrl (mobile)');
    assert.deepEqual(result.errors, []);
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: `${prefix}Notes/hello world è.md` }));
    assert.equal(head.Metadata?.mtime, String(va.files.get('Notes/hello world è.md')!.mtime));
    assert.ok(head.LastModified instanceof Date, 'HeadObject returns LastModified');
  });

  await t.test('second device downloads, then nothing churns', async () => {
    const { result } = await run(B);
    assert.equal(result.downloaded, 2);
    assert.equal(vb.text('Notes/hello world è.md'), 'hello');
    assert.deepEqual(count((await run(B)).plan), NO_CHANGES);
    assert.deepEqual(count((await run(A)).plan), NO_CHANGES);
  });

  await t.test('a delete reaches the other device and lands in .trash', async () => {
    va.remove('100% sure.md');
    await step();
    assert.equal((await run(A)).result.deleted, 1);
    const copies = await listKeys(`${prefix}.trash/`);
    assert.equal(copies.length, 1);
    assert.ok(copies[0].endsWith('/100% sure.md'));
    const trashed = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: copies[0] }));
    assert.ok(trashed.ContentLength === 'percent'.length, 'recoverable copy kept in the bucket .trash/');
    const b = await run(B);
    assert.equal(b.result.trashedLocally, 1);
    assert.equal(vb.text('.trash/100% sure.md'), 'percent');
  });

  await t.test('an object uploaded by another tool uses LastModified', async () => {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: `${prefix}from-console.md`, Body: 'via console' }));
    await step();
    const { plan } = await run(A);
    assert.equal(plan.downloads.some(d => d.path === 'from-console.md'), true);
    assert.equal(va.text('from-console.md'), 'via console');
    assert.deepEqual(count((await run(A)).plan), NO_CHANGES);
  });

  await t.test('prefix migration copies odd file names and keeps metadata', async () => {
    const C = await makeDevice(client as any, va, { bucket, prefix: `${runId}/b/` });
    const { copied, failed } = await C.migratePrefix(prefix);
    assert.deepEqual(failed, []);
    assert.ok(copied >= 2);
    const src = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: `${prefix}Notes/hello world è.md` }));
    const dst = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: `${runId}/b/Notes/hello world è.md` }));
    assert.equal(dst.Metadata?.mtime, src.Metadata?.mtime);
    assert.deepEqual(count(await C.analyze()), NO_CHANGES);
  });

  // "Città.md" decomposed (NFD, as iOS/macOS can report it) and composed (NFC).
  const nfd = 'Citta\u0300.md', nfc = 'Citt\u00e0.md';

  await t.test('QStorage stores and lists an NFD key byte for byte', async () => {
    const p = `${runId}/nfd/`;
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: `${p}${nfd}`, Body: 'nfd' }));
    const listed = await listKeys(p);
    assert.deepEqual(listed, [`${p}${nfd}`], 'listed with the exact bytes it was stored under');
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: `${p}${nfd}` }));
    assert.equal(head.ContentLength, 3);
    // Whether the server treats the NFC spelling as the same key: the sync
    // logic must not depend on it, so this only records what QStorage does.
    const nfcHead = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: `${p}${nfc}` })).then(() => 'same object', () => 'not found');
    console.log(`QStorage: HEAD with the NFC spelling of an NFD key -> ${nfcHead}`);
  });

  await t.test('an iPhone vault with NFD names and a PC share one NFC key per note', async () => {
    const p = `${runId}/c/`;
    const phone = new FakeVault(true, 'decompose'), pc = new FakeVault();
    const PHONE = await makeDevice(client as any, phone, { bucket, prefix: p });
    const PC = await makeDevice(client as any, pc, { bucket, prefix: p });
    phone.edit(`dir/${nfc}`, 'from the phone');
    assert.deepEqual(phone.notePaths(), [`dir/${nfd}`]);
    assert.equal((await run(PHONE)).result.uploaded, 1);
    assert.deepEqual(await listKeys(p), [`${p}dir/${nfc}`]);
    assert.equal((await run(PC)).result.downloaded, 1);
    pc.edit(`dir/${nfc}`, 'edited on the PC');
    await step();
    await run(PC);
    assert.equal((await run(PHONE)).result.downloaded, 1);
    assert.deepEqual(phone.notePaths(), [`dir/${nfd}`], 'no second copy on the phone');
    assert.equal(phone.text(`dir/${nfd}`), 'edited on the PC');
    assert.deepEqual(count((await run(PHONE)).plan), NO_CHANGES);
    assert.deepEqual(count((await run(PC)).plan), NO_CHANGES);
    assert.deepEqual(await listKeys(p), [`${p}dir/${nfc}`]);
  });
});

// Aitta skips HeadObject for objects whose listing fingerprint (ETag, size,
// LastModified) is unchanged since it last read their metadata. This records
// what QStorage does on overwrite, and asserts the one property that skip
// depends on: different bytes always produce a different fingerprint.
test('live: an overwrite changes the listing fingerprint', async (t) => {
  if (!bucket || !process.env.QSTORAGE_ACCESS_KEY_ID) {
    t.skip('no credentials or bucket configured in .env');
    return;
  }
  const Key = `${runId}/fingerprint/note.md`;
  const listed = async () => {
    const r = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: Key }));
    const o = r.Contents?.find(c => c.Key === Key)!;
    return { etag: o.ETag, size: o.Size, lastModified: o.LastModified?.toISOString() };
  };
  const put = (Body: string, mtime: string) =>
    client.send(new PutObjectCommand({ Bucket: bucket, Key, Body, Metadata: { mtime } }));
  const head = async () => {
    const h = await client.send(new HeadObjectCommand({ Bucket: bucket, Key }));
    return { etag: h.ETag, size: h.ContentLength, lastModified: h.LastModified?.toISOString(), mtime: h.Metadata?.mtime };
  };

  await put('same bytes', '1');
  const first = await listed();
  console.log('QStorage fingerprint: first PUT', JSON.stringify({ list: first, head: await head() }));
  await put('same bytes', '2');
  const sameBytesFast = await listed();
  console.log('QStorage fingerprint: same bytes, new mtime, same second', JSON.stringify({ list: sameBytesFast, head: await head() }));
  await new Promise(r => setTimeout(r, 1500));
  await put('same bytes', '3');
  const sameBytesLater = await listed();
  console.log('QStorage fingerprint: same bytes, new mtime, 1.5 s later', JSON.stringify({ list: sameBytesLater, head: await head() }));
  await put('other bytes', '4');
  const otherBytes = await listed();
  console.log('QStorage fingerprint: different bytes', JSON.stringify({ list: otherBytes, head: await head() }));

  assert.notDeepEqual(otherBytes, sameBytesLater, 'different bytes must change the listing fingerprint');
  assert.notEqual(otherBytes.etag, sameBytesLater.etag, 'different bytes must change the ETag');
});
