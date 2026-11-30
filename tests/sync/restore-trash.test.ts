import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeS3, FakeVault, clock, makeDevice, sync, tick } from './fakes';

test('recovery lists only the exact trash prefix and keeps legacy and repeated deletions distinct', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault, { remoteTrashRetention: 'forever' });
  const path = 'folder/café.md';
  for (const text of ['first', 'second']) {
    vault.edit(path, text);
    await sync(device);
    vault.remove(path);
    await sync(device);
  }
  const trash = 'vault/.trash/';
  const legacy = trash + 'folder/cafe\u0301.md';
  s3.putForeign(legacy, 'legacy');
  const outside = ['vault/.trash-old/stray.md', 'other/.trash/stray.md', '.trash/stray.md'];
  const invalid = [trash + '../stray.md', trash + '.obsidian/stray.md', trash + 'folder/'];
  for (const key of [...outside, ...invalid]) s3.putForeign(key, 'stray');
  const keys = s3.trashCopies('vault/', path).filter(key => !invalid.includes(key));
  const pages: Array<string | undefined> = [];
  s3.onList = (prefix, token) => {
    if (prefix !== trash) return;
    pages.push(token);
    return {
      Contents: (token ? [keys[1], legacy] : [keys[0], ...outside, ...invalid])
        .map(Key => ({ Key, Size: s3.objects.get(Key)!.body.byteLength, LastModified: s3.objects.get(Key)!.lastModified })),
      NextContinuationToken: token ? undefined : 'next',
    };
  };
  const copies = await device.listTrashCopies();
  assert.deepEqual(pages, [undefined, 'next']);
  assert.deepEqual(copies.map(copy => copy.originalPath).sort(), ['folder/cafe\u0301.md', path, path]);
  assert.equal(copies.every(copy => copy.deletedAt instanceof Date), true);
  const earlier = copies.find(copy => copy.key.endsWith('/' + path) && s3.text('vault/' + copy.key) === 'first')!;
  assert.deepEqual(await device.restoreTrashCopy(earlier), { kind: 'restored', path });
  assert.equal(vault.text(path), 'first');
  assert.equal(s3.text('vault/' + earlier.key), 'first');
  vault.remove(path);
  const legacyCopy = copies.find(copy => copy.originalPath === 'folder/cafe\u0301.md')!;
  assert.deepEqual(await device.restoreTrashCopy(legacyCopy), { kind: 'restored', path });
  assert.equal(vault.text(path), 'legacy');
});

test('a rapid restore uses a fresh mtime so a second device with stale history downloads it', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const a = new FakeVault();
  const b = new FakeVault();
  const writer = await makeDevice(s3, a);
  const reader = await makeDevice(s3, b);
  const path = 'note.md';
  a.edit(path, 'recover me');
  await writer.executePlan(await writer.analyze());
  await reader.executePlan(await reader.analyze());
  a.remove(path);
  b.remove(path);
  const oldPlan = await reader.analyze();
  assert.equal(oldPlan.deletions.length, 1);
  await writer.executePlan(await writer.analyze());

  const [copy] = await writer.listTrashCopies();
  assert.deepEqual(await writer.restoreTrashCopy(copy), { kind: 'restored', path });
  assert.equal((await writer.executePlan(await writer.analyze())).uploaded, 1);
  await reader.executePreviewed(oldPlan, null);
  assert.equal((await sync(reader)).result.downloaded, 1);
  assert.equal(a.text(path), 'recover me');
  assert.equal(b.text(path), 'recover me');
  assert.equal(s3.text('vault/' + path), 'recover me');
});

test('an older restore survives restart and stale deletion even when the vault ignores mtime options', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const a = new FakeVault(false);
  const b = new FakeVault();
  let writer = await makeDevice(s3, a);
  const reader = await makeDevice(s3, b);
  const path = 'note.md';
  a.edit(path, 'first');
  await sync(writer);
  a.remove(path);
  await sync(writer);
  a.edit(path, 'second');
  await writer.executePlan(await writer.analyze());
  await reader.executePlan(await reader.analyze());
  b.remove(path);
  a.remove(path);
  tick(500);
  await writer.executePlan(await writer.analyze());

  const [, older] = await writer.listTrashCopies();
  assert.deepEqual(await writer.restoreTrashCopy(older), { kind: 'restored', path });
  writer = await makeDevice(s3, a);
  assert.equal((await writer.executePlan(await writer.analyze())).uploaded, 1);
  const plan = await reader.analyze();
  assert.equal(plan.deletions.length, 0);
  assert.equal((await reader.executePlan(plan)).downloaded, 1);
  assert.equal(b.text(path), 'first');
  assert.equal(s3.text('vault/' + path), 'first');
  assert.equal((await writer.analyze()).uploads.length, 0);

  // An edit can land at the same time as the synthetic remote revision.
  clock.now = Number(s3.objects.get('vault/' + path)!.meta.mtime);
  a.edit(path, 'first, edited');
  assert.equal((await writer.executePlan(await writer.analyze())).uploaded, 1);
  assert.equal((await reader.executePlan(await reader.analyze())).downloaded, 1);
  assert.equal(b.text(path), 'first, edited');
});

test('an edit following recovery after a clock rollback cannot revive a stale deletion', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const a = new FakeVault();
  const b = new FakeVault();
  const writer = await makeDevice(s3, a);
  const reader = await makeDevice(s3, b);
  const path = 'note.md';
  const initialTime = clock.now;
  a.edit(path, 'first');
  await writer.executePlan(await writer.analyze());
  await reader.executePlan(await reader.analyze());
  a.remove(path);
  b.remove(path);
  await writer.executePlan(await writer.analyze());

  tick(-60_000);
  const [copy] = await writer.listTrashCopies();
  assert.deepEqual(await writer.restoreTrashCopy(copy), { kind: 'restored', path });
  assert.equal((await writer.executePlan(await writer.analyze())).uploaded, 1);
  clock.now = initialTime;
  a.edit(path, 'first, edited');
  assert.equal((await writer.executePlan(await writer.analyze())).uploaded, 1);
  const plan = await reader.analyze();
  assert.equal(plan.deletions.length, 0);
  assert.equal((await reader.executePlan(plan)).downloaded, 1);
  assert.equal(b.text(path), 'first, edited');
});

test('a remote file created during the recovery download is preserved', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  const key = 'vault/.trash/note.md';
  s3.putForeign(key, 'recovery');
  const [copy] = await device.listTrashCopies();
  s3.onGet = target => {
    if (target === key) s3.putForeign('vault/note.md', 'new remote copy');
  };
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'occupied', alternative: 'note (restored).md' });
  assert.equal(vault.text('note.md'), undefined);
  assert.equal(s3.text('vault/note.md'), 'new remote copy');
});

test('a same-size remote file created after recovery is treated as a conflict', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  s3.putForeign('vault/.trash/note.md', 'recovery');
  const [copy] = await device.listTrashCopies();
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'restored', path: 'note.md' });
  s3.putForeign('vault/note.md', 'new copy');
  const plan = await device.analyze();
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.uploads.length, 0);
  assert.equal(vault.text('note.md'), 'recovery');
  assert.equal(s3.text('vault/note.md'), 'new copy');
});

test('a local file created while a recovery download is in flight is preserved', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  const key = 'vault/.trash/note.md';
  s3.putForeign(key, 'recovery');
  const [copy] = await device.listTrashCopies();
  s3.onGet = target => {
    if (target === key) vault.edit('note.md', 'new local copy');
  };
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'occupied', alternative: 'note (restored).md' });
  assert.equal(vault.text('note.md'), 'new local copy');
  assert.equal(vault.text('note (restored).md'), undefined);
});

test('restore keeps existing folder spelling and avoids an iCloud placeholder', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  await vault.createFolder('cafe\u0301');
  const device = await makeDevice(s3, vault);
  vault.edit('cafe\u0301/.note.md.icloud', 'cloud copy');
  s3.putForeign('vault/.trash/café/note.md', 'recovery');
  const [copy] = await device.listTrashCopies();
  const alternative = 'café/note (restored).md';
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'occupied', alternative });
  assert.deepEqual(await device.restoreTrashCopy(copy, alternative), { kind: 'restored', path: alternative });
  assert.deepEqual(vault.notePaths(), ['cafe\u0301/note (restored).md']);
  assert.equal(vault.text('cafe\u0301/.note.md.icloud'), 'cloud copy');
  assert.equal((await sync(device)).result.uploaded, 1);
  assert.equal(s3.text('vault/' + alternative), 'recovery');
});

test('an occupied original offers a different name, and normal sync preserves both files on both devices', async () => {
  const s3 = new FakeS3();
  const a = new FakeVault();
  const b = new FakeVault();
  const writer = await makeDevice(s3, a);
  const reader = await makeDevice(s3, b);
  const path = 'café.md';
  const existing = 'cafe\u0301.md';
  a.edit(existing, 'keep me');
  await sync(writer);
  await sync(reader);
  s3.putForeign('vault/.trash/' + path, 'recover me');
  const [copy] = await writer.listTrashCopies();
  const alternate = 'café (restored).md';
  assert.deepEqual(await writer.restoreTrashCopy(copy), { kind: 'occupied', alternative: alternate });
  assert.equal(a.text(alternate), undefined);
  assert.deepEqual(await writer.restoreTrashCopy(copy, alternate), { kind: 'restored', path: alternate });
  assert.equal((await sync(writer)).result.uploaded, 1);
  assert.equal((await sync(reader)).result.downloaded, 1);
  assert.equal(a.text(existing), 'keep me');
  assert.equal(b.text(path), 'keep me');
  assert.equal(a.text(alternate), 'recover me');
  assert.equal(b.text(alternate), 'recover me');
});

test('a live copy on another device also makes the original destination occupied', async () => {
  const s3 = new FakeS3();
  const a = new FakeVault();
  const b = new FakeVault();
  const writer = await makeDevice(s3, a);
  const reader = await makeDevice(s3, b);
  b.edit('note.md', 'remote copy');
  await sync(reader);
  s3.putForeign('vault/.trash/note.md', 'recover me');
  const [copy] = await writer.listTrashCopies();
  assert.deepEqual(await writer.restoreTrashCopy(copy), { kind: 'occupied', alternative: 'note (restored).md' });
  assert.equal(a.text('note.md'), undefined);
  assert.equal(s3.text('vault/note.md'), 'remote copy');
});

test('a copy that expires after listing leaves the vault alone', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  s3.putForeign('vault/.trash/folder/note.md', 'expired');
  const [copy] = await device.listTrashCopies();
  s3.objects.delete('vault/' + copy.key);
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'missing' });
  assert.deepEqual(vault.notePaths(), []);
  assert.equal(vault.folders.size, 0);
});

test('a legacy copy replaced within the same second after listing asks the user to choose again', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  const key = 'vault/.trash/note.md';
  s3.putForeign(key, 'first copy');
  const [copy] = await device.listTrashCopies();
  s3.putForeign(key, 'later copy');
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'changed' });
  assert.deepEqual(vault.notePaths(), []);
});

test('recovery can create missing nested folders on older Obsidian versions', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  Object.defineProperty(vault, 'createFolder', { value: undefined });
  const device = await makeDevice(s3, vault);
  const path = 'a/b/note.md';
  s3.putForeign('vault/.trash/' + path, 'recovery');
  const [copy] = await device.listTrashCopies();
  assert.deepEqual(await device.restoreTrashCopy(copy), { kind: 'restored', path });
  assert.equal(vault.text(path), 'recovery');
});

test('a failed sync-state write leaves the recovery copy available and creates no local file', async t => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const device = await makeDevice(s3, vault);
  const key = 'vault/.trash/note.md';
  s3.putForeign(key, 'recovery');
  const [copy] = await device.listTrashCopies();
  t.mock.method(vault.adapter, 'write', async () => { throw new Error('state unavailable'); });
  await assert.rejects(device.restoreTrashCopy(copy), /state unavailable/);
  assert.equal(vault.text('note.md'), undefined);
  assert.equal(s3.text(key), 'recovery');
});
