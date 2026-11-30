import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeS3, FakeVault, makeDevice, sync, tick, count, NO_CHANGES } from './fakes';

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
  storage.deleteWithTrashCopy('vault/note-1.md');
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

const STATE = '.obsidian/plugins/aitta-sync/sync-state.json';
const heads = (log: string[]) => log.filter(cmd => cmd === 'HeadObjectCommand').length;

test('a restarted device and a manual review reuse confirmed listings for 3,097 files', async () => {
  const { vault, storage } = await trackedVault(3097);
  const restarted = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  assert.deepEqual(count(await restarted.analyze()), NO_CHANGES);
  assert.equal(heads(storage.log), 0);
  assert.equal((await restarted.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 0);
  assert.ok(storage.log.every(cmd => cmd === 'ListObjectsV2Command'), storage.log.join());
});

test('confirmed listings do not expire', async t => {
  const now = Date.now();
  const wallClock = t.mock.method(Date, 'now', () => now);
  const { engine, storage } = await trackedVault();
  wallClock.mock.mockImplementation(() => now + 30 * 24 * 60 * 60_000);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.deepEqual(storage.log, ['ListObjectsV2Command']);
});

test('a remote edit is still detected on a restarted device, then remembered again', async () => {
  const { vault, storage } = await trackedVault();
  tick();
  storage.putForeign('vault/note-0.md', 'changed remotely');
  const restarted = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  const outcome = await restarted.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.downloaded, 1);
  assert.equal(vault.text('note-0.md'), 'changed remotely');
  storage.log.length = 0;
  // The download replaced the record, so its old listing is gone: one fresh
  // check confirms the new version, after which it is remembered again.
  assert.equal((await restarted.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 1);
  storage.log.length = 0;
  assert.equal((await restarted.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 0);
});

test('a transfer clears the stored listing of the previous version', async () => {
  const { engine, vault } = await trackedVault();
  const before = JSON.parse(await vault.adapter.read(STATE)).files['note-0.md'];
  assert.ok(before.remoteListing, 'listing recorded after a confirmed check');
  tick();
  vault.edit('note-0.md', 'revised');
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind === 'synced' && outcome.result.uploaded, 1);
  const after = JSON.parse(await vault.adapter.read(STATE)).files['note-0.md'];
  assert.equal(after.remoteListing, undefined);
  assert.notEqual(after.remoteMtime, before.remoteMtime);
});

test('a listing is remembered only after the object has been stable for a while', async t => {
  const { engine, storage } = await trackedVault();
  const object = storage.objects.get('vault/note-0.md')!;
  // Same object, freshly listed: a rewrite in the same second as the check
  // would be invisible in the listing, so it must not be remembered yet.
  const now = Math.floor(Date.now() / 1000) * 1000 + 500;
  const wallClock = t.mock.method(Date, 'now', () => now);
  object.lastModified = new Date(now - 500);
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 1);
  storage.log.length = 0;
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 1, 'still too recent: checked again');
  wallClock.mock.mockImplementation(() => now + 15_000);
  storage.log.length = 0;
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 1);
  storage.log.length = 0;
  assert.equal((await engine.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 0, 'settled: remembered');
});

test('checks confirmed next to a failed one are saved for the next start', async t => {
  const { vault, storage } = await trackedVault(20);
  // Drop every stored listing, then let one HEAD fail with a non-retryable error.
  const state = JSON.parse(await vault.adapter.read(STATE));
  for (const record of Object.values<any>(state.files)) delete record.remoteListing;
  await vault.adapter.write(STATE, JSON.stringify(state));
  const restarted = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  const send = storage.send.bind(storage);
  const mock = t.mock.method(storage, 'send', async command => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key === 'vault/note-7.md') {
      throw Object.assign(new Error('HEAD denied'), { name: 'AccessDenied' });
    }
    return send(command);
  });
  const outcome = await restarted.syncAuto();
  assert.equal(outcome.kind, 'nothing');
  if (outcome.kind === 'nothing') assert.deepEqual(outcome.unreadable, ['note-7.md']);
  mock.mock.restore();
  const again = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  storage.log.length = 0;
  assert.equal((await again.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 1, 'only the file that could not be checked');
});

test('a paused auto-sync keeps the checks it finished', async () => {
  const { vault, storage } = await trackedVault(30);
  const state = JSON.parse(await vault.adapter.read(STATE));
  for (const record of Object.values<any>(state.files)) delete record.remoteListing;
  await vault.adapter.write(STATE, JSON.stringify(state));
  const restarted = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  storage.log.length = 0;
  assert.equal((await restarted.syncAuto(undefined, () => heads(storage.log) >= 10)).kind, 'paused');
  const checked = heads(storage.log);
  assert.ok(checked >= 10 && checked < 30, `checked ${checked} before pausing`);
  storage.log.length = 0;
  assert.equal((await restarted.syncAuto()).kind, 'nothing');
  assert.equal(heads(storage.log), 30 - checked, 'only the files not checked before the pause');
});

test('Force full sync checks every file again', async () => {
  const { engine, storage } = await trackedVault(5);
  await engine.forceFullSync();
  assert.deepEqual(count(await engine.analyze()), NO_CHANGES);
  assert.equal(heads(storage.log), 5);
});

test('a local edit always uses fresh metadata, even when the listing still matches', async () => {
  const { engine, vault, storage } = await trackedVault();
  tick();
  // Another device's rewrite that the listing cannot show (same bytes, same second).
  storage.objects.get('vault/note-0.md')!.meta.mtime = String(Date.now() + 60_000);
  vault.edit('note-0.md', 'local edit');
  assert.equal((await engine.syncAuto()).kind, 'conflicts');
  assert.equal(vault.text('note-0.md'), 'local edit');
  assert.equal(storage.text('vault/note-0.md'), 'original');
  assert.equal(storage.log.includes('PutObjectCommand'), false);
});

test('a damaged stored listing falls back to a fresh check', async () => {
  const { vault, storage } = await trackedVault(6);
  const state = JSON.parse(await vault.adapter.read(STATE));
  const damaged = [null, 'x', 42, { etag: '', size: 8, lastModified: 0, mtime: 0 }, { mtime: 'soon' }, {}];
  Object.values<any>(state.files).forEach((record, i) => { record.remoteListing = damaged[i]; });
  await vault.adapter.write(STATE, JSON.stringify(state));
  const restarted = await makeDevice(storage, vault, { remoteTrashRetention: 'forever' });
  storage.log.length = 0;
  assert.deepEqual(count(await restarted.analyze()), NO_CHANGES);
  assert.equal(heads(storage.log), 6);
  storage.log.length = 0;
  assert.deepEqual(count(await restarted.analyze()), NO_CHANGES);
  assert.equal(heads(storage.log), 0, 'repaired by the fresh checks');
});
