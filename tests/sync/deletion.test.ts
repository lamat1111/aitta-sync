import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from 'obsidian';
import { retryDefaults } from '../../src/error-handler';
import { clearLog, recentLogLines } from '../../src/logger';
import { localDeletionHeading, SyncPreviewModal } from '../../src/sync-preview-modal';
import { FakeS3, FakeVault, clock, makeDevice, sync, tick } from './fakes';

const DAY = 86_400_000;
const TRASH = 'vault/.trash/';
const old = () => new Date(clock.now - 30 * DAY - 1);
retryDefaults.baseDelay = 1;

for (const [option, heading] of [
  ['system', 'Move to system trash on this device'],
  ['local', 'Move to .trash on this device'],
  ['none', 'Delete on this device'],
] as const) {
  test(`local ${option} preference controls preview and deletion`, async () => {
    const s3 = new FakeS3();
    const vault = new FakeVault(true, 'decompose');
    const path = 'cafe\u0301.md';
    vault.edit(path, 'note');
    const device = await makeDevice(s3, vault);
    await sync(device);
    s3.deleteWithTrashCopy('vault/caf\u00e9.md');
    vault.trashOption = option;
    assert.equal(localDeletionHeading({ vault } as any), heading);
    assert.equal((await sync(device)).result.trashedLocally, 1);
    assert.deepEqual(vault.trashCalls, [{ path, option }]);
    assert.equal(vault.text(path), undefined);
    assert.equal(vault.text('.trash/' + path), option === 'local' ? 'note' : undefined);
    assert.equal(vault.systemTrash.has(path), option === 'system');
    await sync(device);
    assert.deepEqual([...s3.objects.keys()].filter(key => !key.startsWith(TRASH)), []);
  });
}

test('mobile system preference uses a platform-neutral preview', t => {
  const platform = Platform as { isDesktopApp: boolean };
  platform.isDesktopApp = false;
  t.after(() => { platform.isDesktopApp = true; });
  const vault = new FakeVault();
  vault.trashOption = 'system';
  assert.equal(localDeletionHeading({ vault } as any), "Remove using Obsidian's Deleted files setting");
});

test('manual apply skips a device removal if Obsidian now deletes permanently', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  vault.edit('note.md', 'tracked note');
  await sync(engine);
  s3.deleteWithTrashCopy('vault/note.md');
  const preview = await engine.analyze();
  assert.equal(preview.localDeletions.length, 1);
  vault.trashOption = 'none';
  const { result } = await engine.executePreviewed(preview, null, undefined, {
    remoteTrashRetention: '30-days',
    localTrashOption: 'local',
  });
  assert.equal(result.trashedLocally, 0);
  assert.match(result.skipped[0]?.reason ?? '', /Deleted files setting changed/);
  assert.equal(vault.text('note.md'), 'tracked note');
});

test('a local edit during the final remote check prevents removal even within one second', async t => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  vault.edit('note.md', 'original');
  const mtime = vault.files.get('note.md')!.mtime;
  await sync(engine);
  s3.deleteWithTrashCopy('vault/note.md');
  const preview = await engine.analyze();
  assert.equal(preview.localDeletions.length, 1);
  const send = s3.send.bind(s3);
  t.mock.method(s3, 'send', async command => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key === 'vault/note.md') {
      vault.edit('note.md', 'edited');
      vault.files.get('note.md')!.mtime = mtime + 500;
    }
    return send(command);
  });

  const { result } = await engine.executePreviewed(preview, null);
  assert.equal(result.trashedLocally, 0);
  assert.equal(vault.text('note.md'), 'edited');
});

test('manual apply skips a QStorage removal if retention was disabled since preview', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  vault.edit('note.md', 'tracked note');
  await sync(engine);
  vault.remove('note.md');
  const preview = await engine.analyze();
  assert.equal(preview.deletions.length, 1);
  (engine as any).plugin.settings.remoteTrashRetention = 'none';
  const { result } = await engine.executePreviewed(preview, null, undefined, {
    remoteTrashRetention: '30-days',
    localTrashOption: 'local',
  });
  assert.equal(result.deleted, 0);
  assert.equal(result.retainedRemotely, 0);
  assert.match(result.skipped[0]?.reason ?? '', /retention changed/);
  assert.equal(s3.text('vault/note.md'), 'tracked note');
});

test('remote deletion keeps the original if QStorage acknowledges but loses its trash copy', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  const path = 'caf\u00e9.md';
  vault.edit(path, 'keep this version');
  await sync(engine);
  vault.remove(path);
  s3.dropPut = key => key.startsWith(TRASH);

  const { result } = await sync(engine);
  assert.equal(result.deleted, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(s3.text(`vault/${path}`), 'keep this version');
});

for (const retention of ['none', 'forever', undefined] as const) {
  test(`remote ${retention ?? 'default'} retention handles new deletions and existing trash`, async t => {
    t.mock.method(Date, 'now', () => clock.now);
    const s3 = new FakeS3();
    const vault = new FakeVault();
    vault.edit('old.md', 'note');
    const device = await makeDevice(s3, vault, { remoteTrashRetention: retention });
    await sync(device);
    vault.remove('old.md');
    const { result } = await sync(device);
    assert.equal(result.deleted, 1);
    assert.equal(result.retainedRemotely, retention === 'none' ? 0 : 1);
    assert.equal(s3.text('vault/old.md'), undefined);
    const copies = s3.trashCopies('vault/', 'old.md');
    // Without retention: no copy, only an empty deletion record.
    assert.deepEqual(copies.map(key => s3.text(key)), retention === 'none' ? [''] : ['note']);
    assert.equal(s3.log.includes('CopyObjectCommand'), retention !== 'none');
    s3.putForeign(TRASH + 'previous.md', 'previously deleted');
    tick(31 * DAY);
    await sync(device);
    assert.deepEqual(s3.trashCopies('vault/', 'old.md').map(key => s3.text(key)), retention === 'forever' ? ['note'] : []);
    assert.equal(s3.text(TRASH + 'previous.md'), retention === undefined ? undefined : 'previously deleted');
  });
}

test('trash cleanup stops if retention changes while the trash listing is in flight', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const device = await makeDevice(s3, new FakeVault());
  const key = TRASH + 'expired.md';
  s3.putForeign(key, 'recoverable content');
  s3.objects.get(key)!.lastModified = old();
  s3.onList = prefix => {
    if (prefix === TRASH) (device as any).plugin.settings.remoteTrashRetention = 'forever';
    return undefined;
  };
  await device.pruneRemoteTrash();
  assert.equal(s3.text(key), 'recoverable content');
});

test('pruning is paginated and scoped to the exact trash prefix, based on LastModified', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const device = await makeDevice(s3, new FakeVault());
  const expired = [TRASH + 'one.md', TRASH + 'nested/cafe\u0301.md'];
  const outside = ['vault/live.md', 'vault/.trash', 'vault/.trash-old/a.md', 'vault/.trashcan/a.md', 'vault-sibling/.trash/a.md', '.trash/a.md'];
  const boundary = TRASH + 'boundary.md';
  const fresh = TRASH + 'fresh.md';
  const missingDate = TRASH + 'missing-date.md';
  for (const key of [...expired, ...outside, boundary, fresh, missingDate]) {
    s3.putForeign(key, key);
    const object = s3.objects.get(key)!;
    object.lastModified = key === fresh ? new Date(clock.now) : key === boundary ? new Date(clock.now - 30 * DAY) : old();
    object.meta.mtime = String(key === fresh ? old().getTime() : clock.now);
  }
  const deleted: string[] = [];
  s3.onDelete = key => deleted.push(key);
  const tokens: Array<string | undefined> = [];
  s3.onList = (prefix, token) => {
    if (prefix !== TRASH) return;
    tokens.push(token);
    if (token) assert.deepEqual(deleted, [], 'list all pages before deleting');
    const keys = token ? [expired[1], boundary, fresh, missingDate] : [expired[0], ...outside];
    return {
      Contents: keys.map(Key => ({ Key, LastModified: Key === missingDate ? undefined : s3.objects.get(Key)!.lastModified })),
      NextContinuationToken: token ? undefined : 'page-2',
    };
  };
  await device.pruneRemoteTrash();
  assert.deepEqual(tokens, [undefined, 'page-2']);
  assert.deepEqual(deleted, expired);
  for (const key of [...outside, boundary, fresh, missingDate]) assert.equal(s3.text(key), key);
});

test('pruning keeps a trash copy replaced after listing', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const key = TRASH + 'replaced.md';
  s3.onList = prefix => {
    if (prefix !== TRASH) return;
    s3.putForeign(key, 'replacement');
    return { Contents: [{ Key: key, LastModified: old() }] };
  };
  const device = await makeDevice(s3, new FakeVault());
  await device.pruneRemoteTrash();
  assert.equal(s3.text(key), 'replacement');
});

test('a failed prune is logged, leaves sync successful, and retries one day later after restart', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  clearLog();
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const key = TRASH + 'old.md';
  const other = TRASH + 'also-old.md';
  for (const path of [key, other]) {
    s3.putForeign(path, 'old');
    s3.objects.get(path)!.lastModified = old();
  }
  let attempts = 0;
  let down = true;
  s3.onDelete = path => {
    if (path !== key) return;
    attempts++;
    if (down) throw new Error('test cleanup failure');
  };
  vault.edit('new.md', 'upload me');
  let device = await makeDevice(s3, vault);
  const { result } = await sync(device);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uploaded, 1);
  assert.equal(attempts, 1);
  assert.equal(s3.text(key), 'old');
  assert.equal(s3.text(other), undefined, 'other expired copies are still cleaned up');
  assert.ok(recentLogLines().some(line => line.includes('QStorage trash cleanup failed') && line.includes('test cleanup failure')));
  down = false;
  device = await makeDevice(s3, vault);
  await device.forceFullSync();
  assert.equal((await device.syncAuto()).kind, 'nothing');
  assert.equal(attempts, 1);
  tick(DAY - 5_000);
  assert.equal((await device.syncAuto()).kind, 'nothing');
  assert.equal(attempts, 2);
  assert.equal(s3.text(key), undefined);
});

test('a no-change manual sync prunes expired trash', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const key = TRASH + 'old.md';
  s3.putForeign(key, 'old');
  s3.objects.get(key)!.lastModified = old();
  const device = await makeDevice(s3, new FakeVault());
  const plugin = {
    settings: {}, syncEngine: device,
    setManualActivity() {}, recordSync() {}, markSuccessfulCheck() {}, rememberManualResult() {},
  };
  const modal = new SyncPreviewModal({ vault: new FakeVault() } as any, device, plugin as any);
  const element = {
    empty() {}, addClass() {}, remove() {}, removeAttribute() {}, setText() {}, createEl() { return this; },
    createDiv() { return this; }, addEventListener() {},
  };
  Object.assign(modal, { contentEl: element });
  await modal.onOpen();
  assert.equal(s3.text(key), undefined);
});

test('permanent remote deletion rechecks the note after a failed attempt', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const path = 'note.md';
  vault.edit(path, 'note');
  const device = await makeDevice(s3, vault, { remoteTrashRetention: 'none' });
  await sync(device);
  vault.remove(path);
  let attempts = 0;
  s3.onDelete = () => {
    if (++attempts !== 1) return;
    s3.putForeign('vault/' + path, 'edit during delete');
    throw new Error('test delete failure');
  };
  const { result } = await sync(device);
  assert.equal(attempts, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(s3.text('vault/' + path), 'edit during delete');
});

test('remote trash keeps a live edit made while the recovery copy was written', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'note');
  const device = await makeDevice(s3, vault);
  await sync(device);
  vault.remove('note.md');
  s3.onCopy = key => s3.putForeign(key, 'edit during copy');
  const { result } = await sync(device);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.retainedRemotely, 0, 'a copy alone is not a completed deletion');
  assert.equal(s3.text('vault/note.md'), 'edit during copy');
});

test('preview uses the effective preference when Obsidian provides it', () => {
  const vault = new FakeVault();
  vault.trashOption = 'system';
  const fileManager = { getTrashOption: () => 'local' };
  assert.equal(localDeletionHeading({ vault, fileManager } as any), 'Move to .trash on this device');
});

test('a silent Obsidian trash failure is reported and is retried without re-uploading', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'note');
  const device = await makeDevice(s3, vault);
  await sync(device);
  s3.deleteWithTrashCopy('vault/note.md');
  const trashFile = vault.fileManager.trashFile;
  vault.trashOption = 'system';
  vault.fileManager.trashFile = async () => {};
  const failed = await sync(device);
  assert.equal(failed.result.trashedLocally, 0);
  assert.equal(failed.result.errors.length, 1);
  assert.equal(vault.text('note.md'), 'note');
  vault.fileManager.trashFile = trashFile;
  assert.equal((await sync(device)).result.trashedLocally, 1);
  assert.equal(vault.systemTrash.has('note.md'), true);
  assert.equal(s3.text('vault/note.md'), undefined);
});

test('pruning an old copy cannot delete a concurrent new recovery copy of the same path', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const writer = await makeDevice(s3, vault, { remoteTrashRetention: 'forever' });
  const pruner = await makeDevice(s3, new FakeVault());
  const path = 'note.md';
  vault.edit(path, 'old');
  await sync(writer);
  vault.remove(path);
  await sync(writer);
  const [oldKey] = s3.trashCopies('vault/', path);
  tick(31 * DAY);
  vault.edit(path, 'new');
  await sync(writer);
  vault.remove(path);
  s3.onDelete = async key => {
    if (key === oldKey) assert.equal((await sync(writer)).result.deleted, 1);
  };
  await pruner.pruneRemoteTrash();
  const copies = s3.trashCopies('vault/', path);
  assert.equal(copies.length, 1);
  assert.notEqual(copies[0], oldKey);
  assert.equal(s3.text(copies[0]), 'new');
});

test('remote trash avoids deleting a note that disappeared during the copy', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'note');
  const device = await makeDevice(s3, vault);
  await sync(device);
  vault.remove('note.md');
  s3.onCopy = key => { s3.objects.delete(key); };
  assert.equal((await sync(device)).result.deleted, 1);
  assert.equal(s3.log.includes('DeleteObjectCommand'), false);
  assert.equal(s3.text(s3.trashCopies('vault/', 'note.md')[0]), 'note');
});

test('a folder that replaces a note after stat is never passed to permanent deletion', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const path = 'note.md';
  vault.edit(path, 'note');
  const device = await makeDevice(s3, vault);
  await sync(device);
  s3.deleteWithTrashCopy('vault/' + path);
  vault.trashOption = 'none';
  const plan = await device.analyze();
  const stat = vault.adapter.stat;
  vault.adapter.stat = async target => {
    const checked = await stat(target);
    if (target === path) {
      vault.remove(path);
      vault.edit(path + '/child.md', 'unrelated');
    }
    return checked;
  };
  const result = await device.executePlan(plan);
  assert.equal(result.skipped.length, 1);
  assert.deepEqual(vault.trashCalls, []);
  assert.equal(vault.text(path + '/child.md'), 'unrelated');
});

for (const option of ['system', 'local', 'none'] as const) {
  test(`older Obsidian without trashFile honors the ${option} preference`, async () => {
    const s3 = new FakeS3();
    const vault = new FakeVault();
    const path = 'note.md';
    vault.edit(path, 'note');
    const device = await makeDevice(s3, vault);
    await sync(device);
    s3.deleteWithTrashCopy('vault/' + path);
    vault.trashOption = option;
    Reflect.deleteProperty(vault.fileManager, 'trashFile');
    const { result } = await sync(device);
    assert.deepEqual(result.errors, []);
    assert.equal(result.trashedLocally, 1);
    assert.equal(vault.text(path), undefined);
    assert.equal(vault.text('.trash/' + path), option === 'local' ? 'note' : undefined);
    assert.equal(vault.systemTrash.has(path), option === 'system');
  });
}
