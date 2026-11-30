/**
 * Behaviour tests for the sync engine: two or more simulated devices share
 * one in-memory bucket and run the plugin's real analyzer and engine.
 * Run with `npm test`.
 */
import './setup-dom';
import { test } from 'node:test';
import { S3Client, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { classifyS3Error, S3ErrorType } from '../../src/error-handler';
import assert from 'node:assert/strict';
import { FakeS3, FakeVault, makeDevice, sync, count, tick, NO_CHANGES } from './fakes';
import { AutoSyncManager } from '../../src/auto-sync';
import { ObsidianHttpHandler, buildUrl } from '../../src/obsidian-http-handler';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const obsidianStub: any = require('obsidian');
import { normalizeBucketPrefix, testConnection } from '../../src/qstorage-client';
import { isMassDeletion, MAX_COMPARE_BYTES } from '../../src/sync-analyzer';
import { resolveRemoteMtime } from '../../src/file-transfer';

test('manual preview reports completed timestamp checks as it builds the plan', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('one.md', 'one');
  vault.edit('two.md', 'two');
  const device = await makeDevice(s3, vault);
  await sync(device);

  const updates: string[] = [];
  const plan = await device.analyze(progress => {
    updates.push(progress.stage === 'timestamps' ? `${progress.done}/${progress.total}` : progress.stage);
  });
  assert.deepEqual(updates, ['recovery', 'local', 'remote', '0/2', '1/2', '2/2', 'plan', 'finish']);
  assert.deepEqual(count(plan), NO_CHANGES);
});

test('approved manual sync reports the recheck, file progress, verification, and finalization', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('existing.md', 'existing');
  const device = await makeDevice(s3, vault);
  await sync(device);
  vault.edit('new.md', 'new');
  const preview = await device.analyze();
  let attempts = 0;
  s3.dropPut = key => key === 'vault/new.md' && ++attempts === 1;

  const updates: string[] = [];
  const { result } = await device.executePreviewed(preview, null, update => {
    switch (update.stage) {
      case 'recheck':
        updates.push(update.progress.stage === 'timestamps'
          ? `timestamps ${update.progress.done}/${update.progress.total}`
          : update.progress.stage);
        break;
      case 'apply':
        updates.push(`${update.path} ${update.done}/${update.total}`);
        break;
      case 'retry':
        updates.push(`retry ${update.count} upload on attempt ${update.attempt}`);
        break;
      default:
        updates.push(update.stage);
    }
  });
  assert.deepEqual(updates, [
    'recovery', 'local', 'remote', 'plan', 'finish',
    'new.md 0/1', 'new.md 1/1', 'verify', 'retry 1 upload on attempt 1', 'verify', 'finish',
  ]);
  assert.equal(result.uploaded, 1);
  assert.deepEqual(result.errors, []);
});

for (const honorsMtime of [true, false]) {
  test(`a downloaded file is not re-uploaded on the next sync (mtime option ${honorsMtime ? 'honoured' : 'ignored'})`, async () => {
    const s3 = new FakeS3();
    const va = new FakeVault(honorsMtime), vb = new FakeVault(honorsMtime);
    va.edit('note.md', 'hello');
    const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
    await sync(A); tick();
    const first = await sync(B); tick();
    assert.equal(first.result.downloaded, 1);
    assert.equal(vb.text('note.md'), 'hello');

    for (let round = 0; round < 3; round++) {
      assert.deepEqual(count((await sync(B)).plan), NO_CHANGES, `B round ${round}`); tick();
      assert.deepEqual(count((await sync(A)).plan), NO_CHANGES, `A round ${round}`); tick();
    }
  });
}

test('a new device with an empty vault downloads everything and deletes nothing', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 5; i++) va.edit(`notes/n${i}.md`, `content ${i}`);
  const A = await makeDevice(s3, va);
  await sync(A); tick();

  const fresh = new FakeVault();
  const C = await makeDevice(s3, fresh);
  const { plan, result } = await sync(C);
  assert.equal(plan.deletions.length, 0);
  assert.equal(result.downloaded, 5);
  assert.deepEqual(fresh.notePaths(), va.notePaths());
  assert.equal([...s3.objects.keys()].filter(k => k.startsWith('vault/notes/')).length, 5);
});

test('copied sync state on an empty vault is caught as a mass deletion and auto-sync refuses', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 10; i++) va.edit(`n${i}.md`, `c${i}`);
  const A = await makeDevice(s3, va);
  await sync(A); tick();

  // Someone copies .obsidian (with sync-state.json) to a device before the notes arrive.
  const vc = new FakeVault();
  for (const [p, f] of va.files) if (p.startsWith('.obsidian/')) vc.files.set(p, f);
  const C = await makeDevice(s3, vc);
  const plan = await C.analyze();
  assert.equal(plan.massDeletion, true);
  const outcome = await C.syncAuto();
  assert.equal(outcome.kind, 'mass-deletion');
  assert.equal([...s3.objects.keys()].filter(k => k.endsWith('.md')).length, 10, 'bucket untouched');
});

test('deleting many files locally pauses auto-sync instead of deleting them remotely', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 20; i++) va.edit(`n${i}.md`, `c${i}`);
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  for (let i = 1; i <= 10; i++) va.remove(`n${i}.md`);
  const outcome = await A.syncAuto();
  assert.equal(outcome.kind, 'mass-deletion');
  assert.equal([...s3.objects.keys()].filter(k => k.endsWith('.md')).length, 20);
});

test('auto-sync keeps the local copy when another device deletes a tracked file', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('missing.md', 'only remaining copy');
  vault.edit('other.md', 'still synced');
  const device = await makeDevice(s3, vault);
  await sync(device);
  s3.deleteWithTrashCopy('vault/missing.md');

  const plan = await device.analyze();
  assert.equal(plan.massDeletion, false);
  assert.equal(plan.localDeletions.length, 1);
  const outcome = await device.syncAuto();
  assert.deepEqual(outcome, { kind: 'remote-missing', count: 1, fullyChecked: true });
  assert.equal(vault.text('missing.md'), 'only remaining copy');
});

test('a bulk upload records only new objects that QStorage can confirm', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  for (let i = 0; i < 20; i++) vault.edit(`note-${i}.md`, `file ${i}`);
  const missing = 'vault/note-0.md';
  const omittedFromListing = 'vault/note-1.md';
  s3.dropPut = key => key === missing;
  s3.onList = prefix => ({
    Contents: [...s3.objects]
      .filter(([key]) => key.startsWith(prefix) && key !== omittedFromListing)
      .map(([Key, object]) => ({
        Key, Size: object.body.byteLength, LastModified: object.lastModified,
        ETag: Buffer.from(object.body).toString('base64'),
      })),
  });
  const device = await makeDevice(s3, vault);

  const { result } = await sync(device);
  assert.equal(result.uploaded, 19);
  assert.deepEqual(result.errors.map(error => error.path), ['note-0.md']);
  assert.equal(s3.log.filter(command => command === 'HeadObjectCommand').length, 28);

  s3.onList = undefined;
  const restarted = await makeDevice(s3, vault);
  const plan = await restarted.analyze();
  assert.deepEqual(plan.uploads.map(action => action.path), ['note-0.md']);
  assert.equal(plan.localDeletions.length, 0);
  assert.equal(plan.unchanged.some(action => action.path === 'note-1.md' && action.untracked), false);
  assert.equal(vault.text('note-0.md'), 'file 0');
});

test('sync retries an acknowledged upload that did not persist', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('retry.md', 'retry');
  vault.edit('other.md', 'do not retry');
  const device = await makeDevice(s3, vault);
  let attempts = 0;
  s3.dropPut = key => key === 'vault/retry.md' && ++attempts === 1;

  const { result } = await sync(device);
  assert.equal(attempts, 2);
  assert.equal(s3.log.filter(command => command === 'PutObjectCommand').length, 3);
  assert.equal(result.uploaded, 2);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(count(await device.analyze()), NO_CHANGES);
});

test('a stored upload without an ETag in its response is verified using its upload ID', async t => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'local');
  const device = await makeDevice(s3, vault);
  const send = s3.send.bind(s3);
  t.mock.method(s3, 'send', async command => {
    const response = await send(command);
    return command.constructor.name.startsWith('PutObjectCommand') ? {} : response;
  });

  const { result } = await sync(device);
  assert.equal(result.uploaded, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(s3.log.filter(command => command === 'PutObjectCommand').length, 1);
});

test('an upload retry leaves a remote copy that appeared since verification alone', async t => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'local');
  const device = await makeDevice(s3, vault);
  s3.dropPut = () => true;
  const send = s3.send.bind(s3);
  let checks = 0;
  t.mock.method(s3, 'send', async command => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && ++checks === 3) {
      tick();
      s3.putForeign('vault/note.md', 'peer edit');
    }
    return send(command);
  });

  const { result } = await sync(device);
  assert.equal(result.uploaded, 0);
  assert.equal(result.skipped[0]?.path, 'note.md');
  assert.equal(s3.log.filter(command => command === 'PutObjectCommand').length, 1);
  assert.equal(s3.text('vault/note.md'), 'peer edit');
  assert.equal(vault.text('note.md'), 'local');
});

test('an acknowledged update that leaves the old remote version cannot revert the local edit', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'old');
  const device = await makeDevice(s3, vault);
  await sync(device);
  vault.edit('note.md', 'new');
  s3.dropPut = key => key === 'vault/note.md';

  const { result } = await sync(device);
  assert.equal(result.uploaded, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(s3.text('vault/note.md'), 'old');
  const plan = await device.analyze();
  assert.deepEqual(plan.uploads.map(action => action.path), ['note.md']);
  assert.equal(plan.downloads.length, 0);
  assert.equal(vault.text('note.md'), 'new');
});

test('bulk verification rejects a different same-size object created during a dropped upload', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  for (let i = 0; i < 16; i++) vault.edit(`note-${i}.md`, 'local');
  s3.dropPut = key => {
    if (key !== 'vault/note-0.md') return false;
    s3.putForeign(key, 'other');
    return true;
  };

  const { result } = await sync(device);
  assert.equal(result.uploaded, 15);
  assert.deepEqual(result.errors.map(error => error.path), ['note-0.md']);
  const plan = await device.analyze();
  assert.equal(plan.conflicts[0]?.path, 'note-0.md');
  assert.equal(plan.downloads.length, 0);
  assert.equal(vault.text('note-0.md'), 'local');
});

test('manual sync can keep missing local files and upload other reviewed changes', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('missing.md', 'keep locally');
  const device = await makeDevice(s3, vault);
  await sync(device);
  s3.deleteWithTrashCopy('vault/missing.md');
  vault.edit('new.md', 'upload');
  const preview = await device.analyze();
  assert.equal(preview.localDeletions.length, 1);

  const { result, keptLocally } = await device.executePreviewed(preview, null, undefined, undefined, true);
  assert.equal(keptLocally, 1);
  assert.equal(result.trashedLocally, 0);
  assert.deepEqual(result.skipped, []);
  assert.equal(vault.text('missing.md'), 'keep locally');
  assert.equal(s3.text('vault/new.md'), 'upload');
});

test('confirming a local removal applies only to the version in the preview', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'old version');
  vault.edit('other.md', 'still synced');
  const device = await makeDevice(s3, vault);
  await sync(device);
  const key = 'vault/note.md';
  const previous = s3.objects.get(key)!;
  s3.deleteWithTrashCopy(key);
  const preview = await device.analyze();
  assert.equal(preview.localDeletions.length, 1);

  s3.objects.set(key, previous);
  tick();
  vault.edit('note.md', 'new version');
  assert.equal((await sync(device)).result.uploaded, 1);
  s3.deleteWithTrashCopy(key);
  assert.equal((await device.analyze()).localDeletions.length, 1);

  const { result } = await device.executePreviewed(preview, null);
  assert.equal(result.trashedLocally, 0);
  assert.equal(result.skipped[0]?.path, 'note.md');
  assert.equal(vault.text('note.md'), 'new version');
});

test('a delete on one device reaches the other device, recoverable in .trash', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('keep.md', 'k');
  va.edit('old.md', 'x');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  va.remove('old.md');
  const a = await sync(A); tick();
  assert.equal(a.result.deleted, 1);
  assert.equal(s3.objects.has('vault/old.md'), false);

  const b = await sync(B); tick();
  assert.equal(b.result.trashedLocally, 1);
  assert.equal(vb.text('old.md'), undefined);
  assert.equal(vb.text('.trash/old.md'), 'x');

  assert.deepEqual(count((await sync(A)).plan), NO_CHANGES);
  assert.deepEqual(count((await sync(B)).plan), NO_CHANGES);
  assert.equal(va.text('old.md'), undefined, 'not resurrected on A');
});

test('an edit wins over a deletion on another device (deleted remotely, edited here)', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('doc.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  va.remove('doc.md');
  await sync(A); tick();           // A deletes it from the bucket
  vb.edit('doc.md', 'v2 from B'); tick();
  const b = await sync(B); tick(); // B edited it: must re-upload, not trash
  assert.equal(b.result.trashedLocally, 0);
  assert.equal(s3.text('vault/doc.md'), 'v2 from B');
  await sync(A);
  assert.equal(va.text('doc.md'), 'v2 from B');
});

test('an edit wins over a deletion on another device (deleted here, edited remotely)', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('doc.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  vb.edit('doc.md', 'v2 from B'); tick();
  await sync(B); tick();           // remote now has B's edit
  va.remove('doc.md');
  const a = await sync(A); tick(); // A deleted it, but remote changed: restore
  assert.equal(a.result.deleted, 0);
  assert.equal(va.text('doc.md'), 'v2 from B');
  assert.equal(s3.text('vault/doc.md'), 'v2 from B');
});

test('a file deleted on both sides has its metadata cleaned up', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('gone.md', 'x');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  va.remove('gone.md');
  s3.objects.delete('vault/gone.md');
  const { plan } = await sync(A);
  assert.deepEqual(plan.staleMetadata, ['gone.md']);
  assert.equal((await A.analyze()).trackedFileCount, 0);
});

test('a local edit made after the preview is not overwritten by the previewed download', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('n.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  va.edit('n.md', 'v2 from A'); tick();
  await sync(A); tick();
  const preview = await B.analyze();        // shows: download n.md
  assert.equal(preview.downloads.length, 1);
  vb.edit('n.md', 'typed on B while the preview was open'); tick();
  const { result } = await B.executePreviewed(preview, null);
  assert.equal(result.downloaded, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(vb.text('n.md'), 'typed on B while the preview was open');
});

test('a local edit made while the download is in flight is not overwritten', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('n.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  va.edit('n.md', 'v2 from A'); tick();
  await sync(A); tick();
  s3.onGet = () => { tick(); vb.edit('n.md', 'typed on B during the download'); };
  const { result } = await sync(B);
  s3.onGet = null;
  assert.equal(result.downloaded, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(vb.text('n.md'), 'typed on B during the download');
});

test('an upload does not overwrite a remote change that happened after analysis', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('n.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();

  va.edit('n.md', 'A edit'); tick();
  const planA = await A.analyze();          // upload n.md
  vb.edit('n.md', 'B edit'); tick();
  await sync(B); tick();                    // B uploads first
  const result = await A.executePlan(planA);
  assert.equal(result.uploaded, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(s3.text('vault/n.md'), 'B edit');
  const next = await A.analyze();
  assert.equal(next.conflicts.length, 1, 'surfaces as a conflict on the next sync');
});

test('a file uploaded by another tool (no mtime metadata) counts as newer by its LastModified', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('report.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  s3.putForeign('vault/report.md', 'newer copy uploaded via QConsole');
  tick();
  const { plan } = await sync(A);
  assert.equal(plan.downloads.length, 1);
  assert.equal(va.text('report.md'), 'newer copy uploaded via QConsole');
});

test('first sync without history never overwrites: different versions become a conflict', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('todo.md', 'synced from A');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  vb.edit('todo.md', 'unsynced edits on B, older mtime than the bucket copy');
  // B's local copy is older than the bucket's copy.
  vb.files.get('todo.md')!.mtime -= 3_600_000;
  const B = await makeDevice(s3, vb);
  const { plan } = await sync(B);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.downloads.length + plan.uploads.length, 0);
  assert.equal(vb.text('todo.md'), 'unsynced edits on B, older mtime than the bucket copy');
  assert.equal(s3.text('vault/todo.md'), 'synced from A');
});

test('first sync without history: identical copies with different mtimes are recorded, not conflicts', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('same.md', 'identical');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  vb.edit('same.md', 'identical'); // copied by hand: same bytes, new mtime
  const B = await makeDevice(s3, vb);
  assert.deepEqual(count((await sync(B)).plan), NO_CHANGES);
  assert.equal((await B.analyze()).trackedFileCount, 1);
});

test('changing the prefix starts fresh instead of trashing the vault', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 6; i++) va.edit(`n${i}.md`, `c${i}`);
  const A = await makeDevice(s3, va, { prefix: 'old' });
  await sync(A); tick();
  const A2 = await makeDevice(s3, va, { prefix: 'new' });
  const plan = await A2.analyze();
  assert.equal(plan.localDeletions.length, 0);
  assert.equal(plan.uploads.length, 6);
});

test('prefix migration copies keys with spaces, percent signs and accents and keeps mtime metadata', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('My Notes/100% done è.md', 'x');
  va.edit('plain.md', 'y');
  s3.putForeign('old/from console.md', 'z'); // no x-amz-meta-mtime
  tick();
  const A = await makeDevice(s3, va, { prefix: 'old/' });
  await sync(A); tick();
  const B = await makeDevice(s3, va, { prefix: 'new/' });
  const { copied, failed } = await B.migratePrefix('old/');
  assert.deepEqual(failed, []);
  assert.equal(copied, 3);
  assert.equal(
    s3.objects.get('new/from console.md')?.meta.mtime,
    String(s3.objects.get('old/from console.md')!.lastModified.getTime()),
    'copy of a metadata-less object is stamped with the source LastModified'
  );
  assert.equal(s3.objects.get('new/My Notes/100% done è.md')?.meta.mtime, s3.objects.get('old/My Notes/100% done è.md')?.meta.mtime);
  const plan = await B.analyze();
  assert.deepEqual(count(plan), NO_CHANGES, 'migrated copies count as already in sync');
});

test('first-contact comparison: large files are not downloaded, results are remembered', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  const big = 'x'.repeat(MAX_COMPARE_BYTES + 1);
  va.edit('video.bin', big);
  va.edit('note.md', 'same size A');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  vb.edit('video.bin', big);           // same bytes, new mtime
  vb.edit('note.md', 'same size B');   // same size, different bytes
  const B = await makeDevice(s3, vb);

  s3.gets = 0;
  const first = await B.analyze();
  assert.equal(s3.gets, 1, 'only the small file is downloaded for comparison');
  assert.deepEqual(first.conflicts.map(c => c.path).sort(), ['note.md', 'video.bin']);
  assert.match(first.conflicts.find(c => c.path === 'video.bin')!.reason, /too large to compare/);

  s3.gets = 0;
  await B.analyze();
  assert.equal(s3.gets, 0, 'second analysis reuses the comparison');
});

test('after Force Full Sync, a later delete still propagates (identical files are re-tracked)', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('x.md', 'x');
  va.edit('y.md', 'y');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  await A.forceFullSync();
  await B.forceFullSync();
  await sync(A); tick(); await sync(B); tick();

  va.remove('x.md');
  assert.equal((await sync(A)).result.deleted, 1); tick();
  assert.equal((await sync(B)).result.trashedLocally, 1);
  assert.equal(vb.text('x.md'), undefined);
});

test('remote deletions keep a recoverable copy under .trash/ in the bucket, which is never synced', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('gone soon.md', 'keep me');
  va.edit('other.md', 'o');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  va.remove('gone soon.md');
  await sync(A); tick();
  assert.equal(s3.text('vault/gone soon.md'), undefined);
  assert.equal(s3.text(s3.trashCopies('vault/', 'gone soon.md')[0]), 'keep me');
  await sync(B); tick();
  const fresh = new FakeVault();
  const C = await makeDevice(s3, fresh);
  await sync(C);
  assert.deepEqual(fresh.notePaths(), ['other.md'], 'bucket trash is not downloaded');
});

test('a file that cannot be stat-ed is reported, never deleted remotely', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 3; i++) va.edit(`n${i}.md`, 'c');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  va.unstatable.add('n1.md');
  const { plan, result } = await sync(A);
  assert.deepEqual(plan.unreadable, ['n1.md']);
  assert.equal(plan.deletions.length, 0);
  assert.deepEqual(result.unreadable, ['n1.md']);
  assert.equal(s3.text('vault/n1.md'), 'c');
  const outcome = await A.syncAuto();
  assert.deepEqual(outcome, { kind: 'nothing', unreadable: ['n1.md'] });
});

test('a conflict choice is skipped if the side it overwrites changed after the preview', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('c.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  va.edit('c.md', 'A edit'); tick(); await sync(A); tick();
  vb.edit('c.md', 'B edit'); tick();
  const plan = await B.analyze();
  assert.equal(plan.conflicts.length, 1);
  const conflict = plan.conflicts[0];
  vb.edit('c.md', 'B edit, typed again after the preview'); tick();
  const res = await B.executeConflictResolutions([
    { path: 'c.md', choice: 'keep_remote', localMtime: conflict.localMtime!, remoteMtime: conflict.remoteMtime! },
  ]);
  assert.equal(res.downloaded, 0);
  assert.equal(res.skipped.length, 1);
  assert.equal(vb.text('c.md'), 'B edit, typed again after the preview');
});

test('auto-sync: pauses itself on mass deletion and re-runs once for changes made during a sync', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 10; i++) va.edit(`n${i}.md`, 'c');
  const A = await makeDevice(s3, va);
  await sync(A); tick();

  const plugin: any = { app: { vault: { ...va, on: () => ({}), offref: () => {} } } };
  let pausedWith: string | null = null;
  const manager = new AutoSyncManager(plugin, () => A, null, reason => { pausedWith = reason; });
  (manager as any).enabled = true;

  // A change arriving mid-sync requests exactly one follow-up run.
  va.edit('n1.md', 'edited');
  const running = (manager as any).executeAutoSync();
  (manager as any).scheduleSync();
  await running;
  assert.notEqual((manager as any).debounceTimer, null, 'follow-up sync scheduled');
  (manager as any).clearTimers();

  for (let i = 1; i <= 10; i++) va.remove(`n${i}.md`);
  await (manager as any).executeAutoSync();
  assert.equal(manager.isPaused(), true);
  assert.equal(pausedWith, 'mass-deletion');
  assert.equal(manager.getAutoPauseReason(), 'mass-deletion');
  assert.equal([...s3.objects.keys()].filter(k => /^vault\/n\d+\.md$/.test(k)).length, 10);
  manager.destroy();
});

test('force full sync forgets history without deleting anything', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('a.md', 'a');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  await B.forceFullSync();
  const { plan } = await sync(B);
  assert.equal(plan.deletions.length + plan.localDeletions.length, 0);
  assert.deepEqual(count(plan), NO_CHANGES);
});

test('the legacy .sync-metadata.json object is never downloaded', async () => {
  const s3 = new FakeS3();
  s3.putForeign('vault/.sync-metadata.json', '{"files":{}}');
  s3.putForeign('vault/folder/', '');
  const vault = new FakeVault();
  const A = await makeDevice(s3, vault);
  const { plan } = await sync(A);
  assert.deepEqual(count(plan), NO_CHANGES);
});

test('concurrent syncs are serialized (no double execution)', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 4; i++) va.edit(`n${i}.md`, `c${i}`);
  const A = await makeDevice(s3, va);
  const [r1, r2] = await Promise.all([A.syncAuto(), A.syncAuto()]);
  const uploaded = [r1, r2].reduce((n, r) => n + (r.kind === 'synced' ? r.result.uploaded : 0), 0);
  assert.equal(uploaded, 4);
  assert.equal(r2.kind, 'nothing');
});

test('requestUrl handler: URL, headers, body and response mapping', async () => {
  assert.equal(
    buildUrl({ method: 'GET', protocol: 'https:', hostname: 'h.example', path: '/b/a%20b.md', headers: {},
      query: { 'list-type': '2', prefix: "vault/it's (1)", 'continuation-token': 'a+b/c=', uploads: null } }),
    "https://h.example/b/a%20b.md?continuation-token=a%2Bb%2Fc%3D&list-type=2&prefix=vault%2Fit%27s%20%281%29&uploads"
  );

  let seen: any = null;
  obsidianStub.transport = async (p: any) => {
    seen = p;
    return { status: 200, headers: { ETag: '"abc"', 'X-Amz-Meta-Mtime': '123' }, arrayBuffer: new TextEncoder().encode('hello').buffer };
  };
  try {
    const handler = new ObsidianHttpHandler();
    const { response } = await handler.handle({
      method: 'PUT', protocol: 'https:', hostname: 'h.example', path: '/b/k', headers: {
        host: 'h.example', 'content-length': '3', 'Content-Type': 'application/octet-stream', 'x-amz-meta-mtime': '123', authorization: 'sig',
      }, body: new Uint8Array([1, 2, 3]).subarray(1),
    });
    assert.equal(seen.method, 'PUT');
    assert.equal(seen.contentType, 'application/octet-stream', 'signed Content-Type passed explicitly (mobile)');
    assert.equal(seen.throw, false, 'SDK must see 4xx/5xx responses to classify errors');
    assert.deepEqual(Object.keys(seen.headers).sort(), ['Content-Type', 'authorization', 'x-amz-meta-mtime']);
    assert.deepEqual([...new Uint8Array(seen.body)], [2, 3], 'only the viewed bytes are sent');
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['x-amz-meta-mtime'], '123', 'header names lower-cased for the SDK');
    assert.ok(response.body instanceof ReadableStream);
    assert.equal(await new Response(response.body as ReadableStream).text(), 'hello');

    const head = await handler.handle({ method: 'HEAD', protocol: 'https:', hostname: 'h.example', path: '/b/k', headers: {} });
    assert.equal((await new Response(head.response.body as ReadableStream).arrayBuffer()).byteLength, 0);
  } finally {
    obsidianStub.transport = null;
  }
});

// CRC32 (IEEE), base64 of the big-endian value, as in x-amz-checksum-crc32.
function crc32Base64(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const out = new Uint8Array([crc >>> 24, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255]);
  return btoa(String.fromCharCode(...out));
}

function sdkClient(timeoutMs?: () => number) {
  return new S3Client({
    endpoint: 'https://qstorage.example', region: 'q-world-1', forcePathStyle: true,
    credentials: { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' },
    requestHandler: new ObsidianHttpHandler(timeoutMs) as any,
    maxAttempts: 1,
  });
}

test('Test Connection distinguishes list permission and credential errors', async () => {
  try {
    for (const [code, expected] of [
      ['AccessDenied', /denied access while listing the bucket/],
      ['InvalidAccessKeyId', /does not recognize the Access Key ID/],
      ['SignatureDoesNotMatch', /rejected the request signature/],
    ] as const) {
      obsidianStub.transport = async () => ({
        status: 403,
        headers: { 'content-type': 'application/xml' },
        arrayBuffer: new TextEncoder().encode(`<Error><Code>${code}</Code><Message>denied</Message></Error>`).buffer,
      });
      const result = await testConnection({
        accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret', bucketName: 'fixture-bucket', bucketPrefix: 'test',
      });
      assert.equal(result.success, false);
      assert.match(result.message, expected);
    }
  } finally {
    obsidianStub.transport = null;
  }
});

test('requestUrl handler through the real SDK: checksummed download, S3 errors, network failures, timeout', { timeout: 15_000 }, async () => {
  try {
    // A download carrying a checksum header must still be readable (Blob bodies broke this).
    const body = new TextEncoder().encode('note text');
    obsidianStub.transport = async () => ({
      status: 200,
      headers: { 'Content-Length': String(body.byteLength), 'x-amz-checksum-crc32': crc32Base64(body), 'x-amz-meta-mtime': '42' },
      arrayBuffer: body.slice().buffer,
    });
    const got = await sdkClient().send(new GetObjectCommand({ Bucket: 'b', Key: 'k.md', ChecksumMode: 'ENABLED' }));
    assert.equal(await got.Body!.transformToString(), 'note text');
    assert.equal(got.Metadata?.mtime, '42');

    // An S3 XML error becomes a classified S3 error.
    obsidianStub.transport = async () => ({
      status: 403,
      headers: { 'content-type': 'application/xml' },
      arrayBuffer: new TextEncoder().encode('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>denied</Message></Error>').buffer,
    });
    await assert.rejects(sdkClient().send(new ListObjectsV2Command({ Bucket: 'b' })), (e: any) => {
      assert.equal(classifyS3Error(e).type, S3ErrorType.AUTH);
      return true;
    });

    // A transport failure (as Electron reports it) is a retryable network error.
    obsidianStub.transport = async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); };
    await assert.rejects(sdkClient().send(new ListObjectsV2Command({ Bucket: 'b' })), (e: any) => {
      const c = classifyS3Error(e);
      assert.equal(c.type, S3ErrorType.NETWORK);
      assert.equal(c.retryable, true);
      assert.match(c.message, /net::ERR_CONNECTION_REFUSED/, 'the real reason reaches the UI');
      return true;
    });

    // A request that never answers times out instead of hanging the sync queue.
    obsidianStub.transport = () => new Promise(() => {});
    await assert.rejects(sdkClient(() => 50).send(new ListObjectsV2Command({ Bucket: 'b' })), (e: any) => {
      assert.equal(classifyS3Error(e).type, S3ErrorType.NETWORK);
      return true;
    });
  } finally {
    obsidianStub.transport = null;
  }
});

test('plugin bundle loads nothing from Node (required for Obsidian mobile)', () => {
  const fs = require('fs');
  const bundle: string = fs.readFileSync('dist/main.js', 'utf8');
  // The lookbehind skips require(...) quoted inside SDK error message strings.
  const required = [...new Set([...bundle.matchAll(/(?<![[\w.$])require\("([^"]+)"\)/g)].map(m => m[1]))];
  assert.deepEqual(required, ['obsidian'], 'run npm run build first');
});

test('Android: a HEAD that cannot report "not found" still lets new files upload and deletes propagate', async () => {
  const s3 = new FakeS3();
  s3.androidHead = true;
  const phone = new FakeVault(), pc = new FakeVault();
  pc.edit('pc.md', 'from pc');
  const PC = await makeDevice(s3, pc), PHONE = await makeDevice(s3, phone);
  await sync(PC); tick();
  phone.edit('Phone test.md', 'from phone'); tick();
  const first = await sync(PHONE); tick();
  assert.deepEqual(first.result.errors, []);
  assert.equal(first.result.uploaded, 1);
  assert.equal(first.result.downloaded, 1);
  assert.equal(s3.text('vault/Phone test.md'), 'from phone');
  await sync(PC); tick();
  assert.equal(pc.text('Phone test.md'), 'from phone');

  pc.remove('pc.md');
  await sync(PC); tick();
  const del = await sync(PHONE);
  assert.deepEqual(del.result.errors, []);
  assert.equal(del.result.trashedLocally, 1);
});

test('Android: a failing HEAD is never read as "missing" when the file exists or the listing fails', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('x.md', 'v1');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  const tm = (A as any).transferManager;

  // The object exists but HEAD fails anyway: must stay an error.
  const realSend = s3.send.bind(s3);
  s3.send = async (cmd: any) => {
    if (cmd.constructor.name.startsWith('HeadObjectCommand')) {
      throw Object.assign(new Error('Network error: Stream closed'), { name: 'NetworkError' });
    }
    return realSend(cmd);
  };
  await assert.rejects(tm.headFile('x.md'), /Stream closed/);
  s3.send = realSend;

  // The object is missing but the confirming listing fails too: still an error.
  s3.androidHead = true;
  s3.listDown = true;
  await assert.rejects(tm.headFile('missing.md'), /Stream closed/);
  s3.listDown = false;
  assert.equal(await tm.headFile('missing.md'), null);
});

test('helpers: prefix normalization, mass-deletion thresholds, remote mtime fallback', () => {
  assert.equal(normalizeBucketPrefix(''), '');
  assert.equal(normalizeBucketPrefix('  vault '), 'vault/');
  assert.equal(normalizeBucketPrefix('/vault//'), 'vault/');
  assert.equal(normalizeBucketPrefix('a/b'), 'a/b/');

  assert.equal(isMassDeletion(0, 100, 100, 100), false);
  assert.equal(isMassDeletion(1, 2, 1, 2), false);
  assert.equal(isMassDeletion(4, 10, 6, 10), false);
  assert.equal(isMassDeletion(5, 20, 15, 20), true);
  assert.equal(isMassDeletion(10, 1000, 990, 1000), false);
  assert.equal(isMassDeletion(51, 10000, 9949, 10000), true);
  assert.equal(isMassDeletion(1, 1, 0, 1), true);

  const lm = new Date(1_000_000);
  assert.equal(resolveRemoteMtime({ mtime: '123456' }, lm), 123456);
  assert.equal(resolveRemoteMtime({}, lm), 1_000_000);
  assert.equal(resolveRemoteMtime({ mtime: 'garbage' }, lm), 1_000_000);
  assert.equal(resolveRemoteMtime(undefined, undefined), 0);
});
