/**
 * QStorage can acknowledge a write it never keeps (measured 2026-11-30, see
 * .agents/probes/qstorage-overwrite-probe.cjs): an overwrite can leave the old
 * version, or remove the object altogether. These tests cover the retries of
 * such overwrites and how a device tells a lost file from a deleted one.
 */
import './setup-dom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryDefaults } from '../../src/error-handler';
import { trashOriginalPath } from '../../src/restore-trash';
import { FakeS3, FakeVault, clock, makeDevice, sync, count, tick, NO_CHANGES } from './fakes';

retryDefaults.baseDelay = 1; // keep the retry pauses short

const KEY = 'vault/note.md';
const puts = (s3: FakeS3) => s3.log.filter(command => command === 'PutObjectCommand').length;
const uploadIdOf = (s3: FakeS3, key = KEY) => s3.objects.get(key)?.meta['upload-id'];

/** One device with note.md synced, then edited locally. */
async function editedNote() {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'old');
  const device = await makeDevice(s3, vault);
  await sync(device);
  tick();
  vault.edit('note.md', 'new');
  return { s3, vault, device };
}

// --- Retrying unconfirmed overwrites ----------------------------------------

test('a failed batch listing falls back to checking and retrying individual plugin files', async t => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  for (let i = 0; i < 14; i++) vault.edit(`note-${i}.md`, 'note');
  const pluginFiles = ['.obsidian/plugins/example/main.js', '.obsidian/plugins/example/styles.css'];
  for (const path of pluginFiles) vault.edit(path, path);
  const device = await makeDevice(s3, vault);
  const plan = await device.analyze();
  assert.equal(plan.uploads.length, 16);

  const dropped = new Set<string>();
  const keys = new Set(pluginFiles.map(path => `vault/${path}`));
  s3.dropPut = key => keys.has(key) && !dropped.has(key) && Boolean(dropped.add(key));
  const send = s3.send.bind(s3);
  let listFailures = 0;
  t.mock.method(s3, 'send', async (command: any) => {
    if (command.constructor.name.startsWith('ListObjectsV2Command') && listFailures < 4) {
      listFailures++;
      throw new Error('Temporary listing failure');
    }
    return send(command);
  });

  const result = await device.executePlan(plan);
  assert.equal(listFailures, 4);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uploaded, 16);
  assert.equal(puts(s3), 18);
  for (const path of pluginFiles) assert.equal(s3.text(`vault/${path}`), path);
  assert.deepEqual(count(await device.analyze()), NO_CHANGES);
});

test('an overwrite QStorage acknowledges but does not keep is retried and confirmed', async () => {
  const { s3, vault, device } = await editedNote();
  let attempts = 0;
  s3.dropPut = key => key === KEY && ++attempts === 1;

  const { result } = await sync(device);
  assert.equal(attempts, 2);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uploaded, 1);
  assert.equal(s3.text(KEY), 'new');
  assert.equal(vault.text('note.md'), 'new');
  assert.deepEqual(count(await device.analyze()), NO_CHANGES);
});

test('an overwrite that makes QStorage lose the object is retried', async () => {
  const { s3, device } = await editedNote();
  let attempts = 0;
  s3.dropPut = key => {
    if (key !== KEY || ++attempts > 1) return false;
    s3.objects.delete(key); // acknowledged, then NotFound
    return true;
  };

  const { result } = await sync(device);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uploaded, 1);
  assert.equal(s3.text(KEY), 'new');
  assert.deepEqual(count(await device.analyze()), NO_CHANGES);
});

test('dropped overwrites with identical bytes are not confirmed by the listing', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  for (let i = 0; i < 16; i++) vault.edit(`n${i}.md`, `same ${i}`);
  const device = await makeDevice(s3, vault);
  await sync(device);
  tick();
  // Touch every file: same bytes, so the same ETag and size, a new mtime.
  for (let i = 0; i < 16; i++) vault.edit(`n${i}.md`, `same ${i}`);
  const dropped = new Set<string>();
  s3.dropPut = key => !dropped.has(key) && Boolean(dropped.add(key));
  const before = puts(s3);

  const { result } = await sync(device);
  assert.deepEqual(result.errors, []);
  assert.equal(result.uploaded, 16);
  assert.equal(puts(s3) - before, 32, 'each overwrite was retried once');
  for (let i = 0; i < 16; i++) {
    assert.equal(s3.objects.get(`vault/n${i}.md`)!.meta.mtime, String(vault.files.get(`n${i}.md`)!.mtime));
  }
});

test('an overwrite retry never replaces a version another device wrote meanwhile', async t => {
  const { s3, vault, device } = await editedNote();
  s3.dropPut = key => key === KEY;
  const send = s3.send.bind(s3);
  let heads = 0;
  t.mock.method(s3, 'send', async (command: any) => {
    // HEADs: 1 analysis, 2 before the upload, 3 verification, 4 before the retry.
    if (command.constructor.name.startsWith('HeadObjectCommand') && ++heads === 4) {
      tick();
      s3.putForeign(KEY, 'peer edit');
    }
    return send(command);
  });

  const { result } = await sync(device);
  assert.equal(result.uploaded, 0);
  assert.equal(result.skipped[0]?.path, 'note.md');
  assert.equal(puts(s3), 2, 'first sync and the dropped attempt only');
  assert.equal(s3.text(KEY), 'peer edit');
  assert.equal(vault.text('note.md'), 'new');
  assert.equal((await device.analyze()).conflicts[0]?.path, 'note.md');
});

test('an overwrite retry is skipped if the file was edited again', async t => {
  const { s3, vault, device } = await editedNote();
  s3.dropPut = key => key === KEY;
  const send = s3.send.bind(s3);
  let heads = 0;
  t.mock.method(s3, 'send', async (command: any) => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && ++heads === 4) {
      tick();
      vault.edit('note.md', 'newer');
    }
    return send(command);
  });

  const { result } = await sync(device);
  assert.equal(result.uploaded, 0);
  assert.match(result.skipped[0]?.reason ?? '', /local file changed/);
  assert.equal(s3.text(KEY), 'old');
  assert.equal(vault.text('note.md'), 'newer');
  assert.deepEqual((await device.analyze()).uploads.map(action => action.path), ['note.md']);
});

test('an overwrite retry may replace our own earlier attempt that QStorage stored late', async t => {
  const { s3, device } = await editedNote();
  const send = s3.send.bind(s3);
  let late: any;
  let putCount = 0, heads = 0;
  t.mock.method(s3, 'send', async (command: any) => {
    const name = command.constructor.name;
    if (name.startsWith('PutObjectCommand') && command.input.Key === KEY && ++putCount === 1) {
      late = command; // acknowledged, stored only after the verification
      return { ETag: 'pending' };
    }
    if (name.startsWith('HeadObjectCommand') && ++heads === 4) await send(late);
    return send(command);
  });

  const { result } = await sync(device);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.uploaded, 1);
  assert.equal(putCount, 2);
  assert.notEqual(uploadIdOf(s3), late.input.Metadata['upload-id']);
});

test('an overwrite QStorage never keeps fails after three retries and stays pending', async () => {
  const { s3, vault, device } = await editedNote();
  s3.dropPut = key => key === KEY;
  const before = puts(s3);

  const { result } = await sync(device);
  assert.equal(puts(s3) - before, 4);
  assert.deepEqual(result.errors.map(error => error.path), ['note.md']);
  assert.match(result.errors[0].error, /could not confirm/);
  assert.equal(s3.text(KEY), 'old');
  assert.equal(vault.text('note.md'), 'new');
  s3.dropPut = undefined;
  assert.deepEqual((await device.analyze()).uploads.map(action => action.path), ['note.md']);
});

test('manual sync shows the retry of an overwrite', async () => {
  const { s3, device } = await editedNote();
  const preview = await device.analyze();
  let attempts = 0;
  s3.dropPut = key => key === KEY && ++attempts === 1;
  const stages: string[] = [];
  const { result } = await device.executePreviewed(preview, null, update => {
    if (update.stage === 'retry') stages.push(`retry ${update.count} (${update.attempt}/${update.maxAttempts})`);
    else if (update.stage === 'verify' || update.stage === 'finish') stages.push(update.stage);
  });
  assert.deepEqual(stages, ['verify', 'retry 1 (1/3)', 'verify', 'finish']);
  assert.equal(result.uploaded, 1);
});

// --- Lost by QStorage versus deleted by another device ---------------------

/** Two devices that both synced note.md. */
async function twoDevices(opts: Parameters<typeof makeDevice>[2] = {}) {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('note.md', 'shared');
  va.edit('other.md', 'other');
  const A = await makeDevice(s3, va, opts);
  await sync(A);
  tick();
  const B = await makeDevice(s3, vb, opts);
  await sync(B);
  tick();
  return { s3, va, vb, A, B };
}

test('a file QStorage lost is re-uploaded, not removed locally, even by auto-sync', async () => {
  const { s3, vb, A, B } = await twoDevices();
  const mtime = s3.objects.get(KEY)!.meta.mtime;
  s3.objects.delete(KEY); // lost: no trash copy

  const plan = await B.analyze();
  assert.equal(plan.localDeletions.length, 0);
  assert.equal(plan.uploads[0]?.path, 'note.md');
  assert.match(plan.uploads[0].reason, /lost by QStorage/);
  const outcome = await B.syncAuto();
  assert.equal(outcome.kind, 'synced');
  assert.equal(s3.text(KEY), 'shared');
  assert.equal(vb.text('note.md'), 'shared');
  // Put back as it was: the device that synced it sees nothing to do.
  assert.equal(s3.objects.get(KEY)!.meta.mtime, mtime);
  assert.deepEqual(count(await A.analyze()), NO_CHANGES);
  assert.deepEqual(count(await B.analyze()), NO_CHANGES);
});

test('a file another device deleted still needs review before removal here', async () => {
  const { s3, va, vb, A, B } = await twoDevices();
  va.remove('note.md');
  await sync(A);
  assert.equal(s3.trashCopies('vault/', 'note.md').length, 1);

  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.match(plan.localDeletions[0]?.reason ?? '', /deleted on another device/);
  assert.equal((await B.syncAuto()).kind, 'remote-missing');
  assert.equal(vb.text('note.md'), 'shared');
  assert.equal(s3.text(KEY), undefined);
});

test('a device that keeps no QStorage trash cannot tell a loss and asks instead', async () => {
  const { s3, B } = await twoDevices({ remoteTrashRetention: 'none' });
  s3.objects.delete(KEY);
  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.localDeletions[0]?.path, 'note.md');
});

test('after 20 days without a check, a missing trash copy proves nothing', async () => {
  const { s3, B } = await twoDevices();
  const state = (B as any).metadataManager.getState();
  state.lastSyncedAt = state.lastCheckedAt = Date.now() - 21 * 86_400_000;
  s3.objects.delete(KEY);
  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.localDeletions[0]?.path, 'note.md');
});

test('a full check renews the window in which trash records are trusted', async () => {
  const { s3, B } = await twoDevices();
  const state = (B as any).metadataManager.getState();
  state.lastSyncedAt = state.lastCheckedAt = Date.now() - 19 * 86_400_000;
  await B.analyze(); // nothing changed, still a complete check
  state.lastSyncedAt = Date.now() - 21 * 86_400_000;
  s3.objects.delete(KEY);
  assert.equal((await B.analyze()).uploads[0]?.path, 'note.md');
});

test('a trash copy of an older version does not turn a loss into a deletion', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'first');
  vault.edit('other.md', 'other');
  const device = await makeDevice(s3, vault);
  await sync(device);
  s3.deleteWithTrashCopy(KEY); // an earlier deletion elsewhere
  tick();
  vault.edit('note.md', 'second'); // edited here, so it is uploaded again
  assert.equal((await sync(device)).result.uploaded, 1);
  tick();
  s3.objects.delete(KEY); // now lost

  const plan = await device.analyze();
  assert.equal(plan.localDeletions.length, 0);
  assert.match(plan.uploads[0]?.reason ?? '', /lost by QStorage/);
});

test('a trash copy that cannot be checked leaves the file alone', async t => {
  const { s3, vb, B } = await twoDevices();
  s3.deleteWithTrashCopy(KEY);
  const send = s3.send.bind(s3);
  t.mock.method(s3, 'send', async (command: any) => {
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key.startsWith('vault/.trash/')) {
      throw Object.assign(new Error('Network error'), { name: 'NetworkError' });
    }
    return send(command);
  });
  const plan = await B.analyze();
  assert.deepEqual(plan.unreadable, ['note.md']);
  assert.equal(plan.uploads.length + plan.localDeletions.length, 0);
  assert.equal(vb.text('note.md'), 'shared');
});

test('a lost file is not re-uploaded if it reappears before the upload', async () => {
  const { s3, B } = await twoDevices();
  s3.objects.delete(KEY);
  const plan = await B.analyze();
  assert.equal(plan.uploads[0]?.path, 'note.md');
  tick();
  s3.putForeign(KEY, 'came back');
  const result = await B.executePlan(plan);
  assert.equal(result.uploaded, 0);
  assert.equal(result.skipped[0]?.path, 'note.md');
  assert.equal(s3.text(KEY), 'came back');
});

// --- QStorage going back to an older version --------------------------------

test('a device whose newer version was lost keeps it when another device re-uploads an older one', async () => {
  const { s3, va, vb, A, B } = await twoDevices();
  va.edit('note.md', 'newer on A');
  await sync(A); // A's history now has the newer version
  tick();
  s3.objects.delete(KEY); // QStorage loses it before B syncs

  await sync(B); // B re-uploads the version it has
  assert.equal(s3.text(KEY), 'shared');
  const plan = await A.analyze();
  assert.equal(plan.downloads.length, 0, 'the older version must not replace the newer one');
  assert.equal(plan.conflicts[0]?.path, 'note.md');
  assert.equal(va.text('note.md'), 'newer on A');
  assert.equal(vb.text('note.md'), 'shared');
});

test('keeping an older local version in a conflict still reaches the other device', async () => {
  const { s3, va, vb, A, B } = await twoDevices();
  vb.edit('note.md', 'older edit on B');
  tick();
  va.edit('note.md', 'newer edit on A');
  await sync(A);
  tick();
  const plan = await B.analyze();
  const [conflict] = plan.conflicts;
  assert.equal(conflict?.path, 'note.md');
  const result = await B.executeConflictResolutions([{
    path: 'note.md', choice: 'keep_local', localMtime: conflict.localMtime!, remoteMtime: conflict.remoteMtime!,
  }]);
  assert.equal(result.uploaded, 1);
  assert.ok(Number(s3.objects.get(KEY)!.meta.mtime) > conflict.remoteMtime!, 'the kept version gets a later timestamp');
  tick();
  const next = await A.analyze();
  assert.deepEqual(next.downloads.map(action => action.path), ['note.md']);
  assert.equal(next.conflicts.length, 0);
});

test('trash keys map back to the deleted path, hidden paths included', () => {
  const id = `1700000000000-${'a'.repeat(32)}`;
  assert.equal(trashOriginalPath(`.trash/${id}/.obsidian/app.json`), '.obsidian/app.json');
  assert.equal(trashOriginalPath(`.trash/${id}/notes/a.md`), 'notes/a.md');
  assert.equal(trashOriginalPath('.trash/notes/a.md'), 'notes/a.md'); // older plugin versions
  assert.equal(trashOriginalPath('notes/a.md'), undefined);
});

// --- Findings of the independent review -------------------------------------

test('a deletion kept locally is not re-uploaded as lost once its trash copy expires', async () => {
  const { s3, va, vb, A, B } = await twoDevices();
  va.remove('note.md');
  await sync(A);
  const preview = await B.analyze();
  assert.equal(preview.localDeletions[0]?.path, 'note.md');
  await B.executePreviewed(preview, null, undefined, undefined, true); // keep the local copy
  for (const key of s3.trashCopies('vault/', 'note.md')) s3.objects.delete(key); // pruned after 30 days

  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.localDeletions[0]?.path, 'note.md');
  assert.equal((await B.syncAuto()).kind, 'remote-missing');
  assert.equal(s3.text(KEY), undefined);
  assert.equal(vb.text('note.md'), 'shared');
});

test('a disappearance this device could not judge is never re-uploaded later', async () => {
  const { s3, B } = await twoDevices();
  const settings = (B as any).plugin.settings;
  settings.remoteTrashRetention = 'none';
  s3.objects.delete(KEY);
  assert.equal((await B.analyze()).localDeletions[0]?.path, 'note.md');
  settings.remoteTrashRetention = '30-days';
  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.localDeletions[0]?.path, 'note.md');
});

test('a device without retention leaves an empty deletion record that others respect', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('note.md', 'shared');
  va.edit('other.md', 'other');
  const A = await makeDevice(s3, va, { remoteTrashRetention: 'none' });
  await sync(A);
  tick();
  const B = await makeDevice(s3, vb);
  await sync(B);
  tick();

  va.remove('note.md');
  const { result } = await sync(A);
  assert.equal(result.deleted, 1);
  assert.equal(result.retainedRemotely, 0);
  const records = s3.trashCopies('vault/', 'note.md');
  assert.deepEqual(records.map(key => s3.text(key)), [''], 'no content kept');
  assert.equal(s3.objects.get(records[0])!.meta.mtime, String(vb.files.get('note.md')!.mtime));
  assert.deepEqual(await B.listTrashCopies(), [], 'records are not offered for restore');

  const plan = await B.analyze();
  assert.equal(plan.uploads.length, 0);
  assert.match(plan.localDeletions[0]?.reason ?? '', /deleted on another device/);
});

test('a deletion without retention keeps the file if QStorage drops the record', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const device = await makeDevice(s3, vault, { remoteTrashRetention: 'none' });
  vault.edit('note.md', 'keep me');
  await sync(device);
  vault.remove('note.md');
  s3.dropPut = key => key.startsWith('vault/.trash/');
  const { result } = await sync(device);
  assert.equal(result.deleted, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(s3.text(KEY), 'keep me');
});

test('auto-sync asks before re-uploading many lost files at once', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  for (let i = 0; i < 8; i++) vault.edit(`n${i}.md`, `note ${i}`);
  const device = await makeDevice(s3, vault);
  await sync(device);
  for (let i = 0; i < 8; i++) s3.objects.delete(`vault/n${i}.md`); // the prefix was emptied

  const outcome = await device.syncAuto();
  assert.deepEqual(outcome, { kind: 'remote-missing', count: 8, fullyChecked: true });
  assert.equal(s3.objects.size, 0);
  const preview = await device.analyze();
  assert.equal(preview.massLoss, true);
  const { result } = await device.executePreviewed(preview, null);
  assert.equal(result.uploaded, 8, 'a reviewed sync puts them back');
});

test('stopping during upload retries reports the files as skipped and keeps them pending', async () => {
  const { s3, device } = await editedNote();
  s3.dropPut = key => key === KEY;
  let stop = false;
  const send = s3.send.bind(s3);
  (s3 as any).send = async (command: any) => {
    if (command.constructor.name.startsWith('PutObjectCommand') && command.input.Key === KEY) stop = true;
    return send(command);
  };
  const outcome = await device.syncAuto(undefined, () => stop);
  assert.equal(outcome.kind, 'paused');
  const result = (outcome as { result: any }).result;
  assert.deepEqual(result.errors, []);
  assert.match(result.skipped[0]?.reason ?? '', /stopped before QStorage confirmed/);
  (s3 as any).send = send;
  s3.dropPut = undefined;
  assert.deepEqual((await device.analyze()).uploads.map((action: any) => action.path), ['note.md']);
});

// --- Findings of the follow-up review ---------------------------------------

test('a file that comes back is again re-uploaded if QStorage loses it later', async () => {
  const { s3, va, vb, A, B } = await twoDevices();
  const state = (B as any).metadataManager.getState();
  state.lastSyncedAt = state.lastCheckedAt = Date.now() - 21 * 86_400_000;
  s3.objects.delete(KEY);
  assert.equal((await B.analyze()).localDeletions[0]?.path, 'note.md'); // cannot judge: marked
  await sync(A); // A re-uploads it as lost
  assert.equal(s3.text(KEY), 'shared');
  assert.deepEqual(count(await B.analyze()), NO_CHANGES); // back, and the mark is forgotten
  s3.objects.delete(KEY); // lost again
  const plan = await B.analyze();
  assert.equal(plan.localDeletions.length, 0);
  assert.match(plan.uploads[0]?.reason ?? '', /lost by QStorage/);
  assert.equal(va.text('note.md'), vb.text('note.md'));
});

test('a deleted empty note stays restorable, and only deletion records expire without retention', async t => {
  t.mock.method(Date, 'now', () => clock.now);
  const s3 = new FakeS3();
  const keeper = new FakeVault();
  keeper.edit('empty.md', '');
  keeper.edit('full.md', 'content');
  const K = await makeDevice(s3, keeper, { remoteTrashRetention: 'forever' });
  await sync(K);
  keeper.remove('empty.md');
  keeper.remove('full.md');
  await sync(K);
  assert.deepEqual((await K.listTrashCopies()).map(copy => copy.originalPath).sort(), ['empty.md', 'full.md']);

  const nv = new FakeVault();
  nv.edit('gone.md', 'x');
  const N = await makeDevice(s3, nv, { remoteTrashRetention: 'none' });
  await sync(N);
  nv.remove('gone.md');
  await sync(N);
  assert.equal(s3.trashCopies('vault/', 'gone.md').length, 1);
  tick(31 * 86_400_000);
  (N as any).metadataManager.getState().lastTrashPruneAt = undefined;
  await N.pruneRemoteTrash();
  assert.equal(s3.trashCopies('vault/', 'gone.md').length, 0, 'expired record pruned');
  assert.equal(s3.trashCopies('vault/', 'empty.md').length, 1, 'empty note copy kept');
  assert.equal(s3.trashCopies('vault/', 'full.md').length, 1, 'real copy kept');
});

test('a deletion without retention sticks across devices', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('note.md', 'shared');
  va.edit('other.md', 'other');
  const A = await makeDevice(s3, va, { remoteTrashRetention: 'none' });
  await sync(A);
  tick();
  const B = await makeDevice(s3, vb);
  await sync(B);
  tick();
  va.remove('note.md');
  await sync(A);
  assert.equal((await B.syncAuto()).kind, 'remote-missing');
  assert.equal(s3.text(KEY), undefined, 'B did not re-upload it');
  assert.deepEqual(count((await sync(A)).plan), NO_CHANGES, 'A does not get it back');
  assert.equal(va.text('note.md'), undefined);
});
