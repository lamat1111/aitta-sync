import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeS3, FakeVault, makeDevice, sync, tick } from './fakes';

async function trackedVault(count = 2) {
  const storage = new FakeS3();
  const vault = new FakeVault();
  for (let i = 0; i < count; i++) vault.edit(`note-${i}.md`, 'original');
  const engine = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  await sync(engine);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  storage.log.length = 0;
  return { engine, vault, storage };
}

test('idle auto-sync lists once for 1,000 synced files after warming up', async () => {
  const { engine, storage } = await trackedVault(1000);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.deepEqual(storage.log, ['ListObjectsV2Command']);
});

test('auto-sync checks only the edited file and still verifies its overwrite', async () => {
  const { engine, vault, storage } = await trackedVault(1000);
  tick();
  vault.edit('note-0.md', 'revised');
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.uploaded, 1);
  assert.equal(storage.text('vault/note-0.md'), 'revised');
  assert.deepEqual(storage.log, [
    'ListObjectsV2Command', 'HeadObjectCommand', 'HeadObjectCommand', 'PutObjectCommand', 'HeadObjectCommand',
  ]);
});

test('auto-sync detects remote edits and pauses for remote removals after warming up', async () => {
  const { engine, vault, storage } = await trackedVault();
  const key = 'vault/note-0.md';
  const listedAt = storage.objects.get(key)!.lastModified;
  tick();
  storage.putForeign(key, 'changed!');
  storage.objects.get(key)!.meta.mtime = String(listedAt.getTime() + 60_000);
  storage.objects.get(key)!.lastModified = listedAt;
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.downloaded, 1);
  assert.equal(vault.text('note-0.md'), 'changed!');
  assert.equal(storage.log.filter(cmd => cmd === 'HeadObjectCommand').length, 1);
  storage.objects.delete('vault/note-1.md');
  assert.equal((await engine.syncAuto()).kind, 'remote-missing');
  assert.equal(vault.text('note-1.md'), 'original');
});

test('auto-sync still detects conflicts after warming up', async () => {
  const { engine, vault, storage } = await trackedVault();
  tick();
  vault.edit('note-0.md', 'local edit');
  storage.putForeign('vault/note-0.md', 'remote edit');
  assert.equal((await engine.syncAuto()).kind, 'conflicts');
  assert.equal(vault.text('note-0.md'), 'local edit');
  assert.equal(storage.text('vault/note-0.md'), 'remote edit');
  assert.equal(storage.log.includes('PutObjectCommand'), false);
});

test('a listing change forces a fresh HEAD and a failed check is reported as unreadable', async t => {
  const { engine, storage } = await trackedVault();
  const key = 'vault/note-0.md';
  const object = storage.objects.get(key)!;
  object.lastModified = new Date(object.lastModified.getTime() + 60_000);
  const send = storage.send.bind(storage);
  t.mock.method(storage, 'send', async command => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key === key) {
      throw Object.assign(new Error('HEAD denied'), { name: 'AccessDenied' });
    }
    return send(command);
  });
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind, 'nothing');
  if (outcome.kind === 'nothing') assert.deepEqual(outcome.unreadable, ['note-0.md']);
});

test('a HEAD response for a different version cannot seed the cache', async t => {
  const { engine, storage } = await trackedVault();
  const key = 'vault/note-0.md';
  const object = storage.objects.get(key)!;
  object.lastModified = new Date(object.lastModified.getTime() + 60_000);
  const send = storage.send.bind(storage);
  const mock = t.mock.method(storage, 'send', async command => {
    const response = await send(command);
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key === key) {
      return { ...response, ETag: 'different-version' };
    }
    return response;
  });
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  mock.mock.restore();
  storage.log.length = 0;
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.deepEqual(storage.log, ['ListObjectsV2Command', 'HeadObjectCommand']);
});

test('a local deletion uses fresh metadata even for a listing-identical rewrite', async () => {
  const { engine, vault, storage } = await trackedVault();
  tick();
  storage.objects.get('vault/note-0.md')!.meta.mtime = String(Date.now() + 60_000);
  vault.remove('note-0.md');
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.downloaded, 1);
  assert.equal(vault.text('note-0.md'), 'original');
  assert.equal(storage.log.includes('DeleteObjectCommand'), false);
});

test('manual review refreshes metadata and supersedes earlier observations', async () => {
  const { engine, vault, storage } = await trackedVault();
  storage.objects.get('vault/note-0.md')!.meta.mtime = String(Date.now() + 60_000);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.equal((await engine.analyze()).downloads.length, 1);
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.downloaded, 1);
  assert.equal(vault.text('note-0.md'), 'original');
});

test('auto-sync cache hits do not extend the lifetime of a metadata observation', async t => {
  const now = Date.now();
  const wallClock = t.mock.method(Date, 'now', () => now);
  const { engine, vault, storage } = await trackedVault();
  storage.objects.get('vault/note-0.md')!.meta.mtime = String(now + 60_000);
  wallClock.mock.mockImplementation(() => now + 59 * 60_000);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.deepEqual(storage.log, ['ListObjectsV2Command']);
  wallClock.mock.mockImplementation(() => now + 60 * 60_000);
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.downloaded, 1);
  assert.equal(vault.text('note-0.md'), 'original');
});
