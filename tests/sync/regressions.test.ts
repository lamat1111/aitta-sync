/**
 * Regression tests for existing behaviour that had none: conflict choices,
 * exclusions, deletion re-checks, trash safety, multipart uploads, retries.
 * Run with `npm test`.
 */
import './setup-dom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeS3, FakeVault, makeDevice, sync, count, tick, NO_CHANGES } from './fakes';
import { withRetry, retryDefaults } from '../../src/error-handler';
import { FileTransferManager } from '../../src/file-transfer';

retryDefaults.baseDelay = 1; // failing calls are retried; keep the suite fast

/** Two devices with one note in sync, then edited differently on each: a conflict on B. */
async function conflictSetup() {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('c.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  vb.edit('c.md', 'B version'); tick();
  va.edit('c.md', 'A version'); tick();
  await sync(A); tick();
  const plan = await B.analyze();
  assert.equal(plan.conflicts.length, 1);
  return { s3, va, vb, A, B, plan };
}

test('Keep the QStorage version skips a local edit made during the download', async () => {
  const { s3, vb, B, plan } = await conflictSetup();
  const { path, localMtime, remoteMtime } = plan.conflicts[0];
  s3.onGet = key => {
    if (key !== 'vault/c.md') return;
    tick(5_000);
    vb.edit('c.md', 'late local edit');
  };
  const result = await B.executeConflictResolutions([{ path, localMtime: localMtime!, remoteMtime: remoteMtime!, choice: 'keep_remote' }]);
  assert.equal(result.skipped.length, 1);
  assert.equal(vb.text('c.md'), 'late local edit');
});

test('Keep both skips a remote edit made during the download', async () => {
  const { s3, B, plan } = await conflictSetup();
  const { path, localMtime, remoteMtime } = plan.conflicts[0];
  s3.onGet = key => {
    if (key !== 'vault/c.md') return;
    tick(5_000);
    s3.putForeign(key, 'late remote edit');
  };
  const result = await B.executeConflictResolutions([{ path, localMtime: localMtime!, remoteMtime: remoteMtime!, choice: 'keep_both' }]);
  assert.equal(result.skipped.length, 1);
  assert.equal(s3.text('vault/c.md'), 'late remote edit');
});

test('Keep newer needs two known, distinct timestamps', async () => {
  const { s3, vb, B, plan } = await conflictSetup();
  const { path, localMtime } = plan.conflicts[0];
  const originalLocal = vb.text('c.md');
  const originalRemote = s3.text('vault/c.md');
  const result = await B.executeConflictResolutions([{ path, localMtime: localMtime!, remoteMtime: localMtime!, choice: 'keep_newer' }]);
  assert.match(result.skipped[0]?.reason ?? '', /no known newer version/);
  assert.equal(vb.text('c.md'), originalLocal);
  assert.equal(s3.text('vault/c.md'), originalRemote);
});

test('Keep newer skips if the selected remote version becomes older during the download', async () => {
  const { s3, vb, B, plan } = await conflictSetup();
  const { path, localMtime, remoteMtime } = plan.conflicts[0];
  assert.ok(remoteMtime! > localMtime!);
  const localContent = vb.text(path);
  s3.onGet = key => {
    if (key !== 'vault/c.md') return;
    s3.putForeign(key, 'older remote replacement');
    s3.objects.get(key)!.meta.mtime = String(localMtime! - 5_000);
  };
  const result = await B.executeConflictResolutions([{ path, localMtime: localMtime!, remoteMtime: remoteMtime!, choice: 'keep_newer' }]);
  assert.equal(result.skipped.length, 1);
  assert.equal(vb.text(path), localContent);
});

test('Keep newer rechecks timestamp order even inside the regular sync tolerance', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const engine = await makeDevice(s3, vault);
  const path = 'c.md';
  vault.edit(path, 'local copy');
  const { mtime } = (await vault.adapter.stat(path))!;
  const key = 'vault/' + path;
  s3.putForeign(key, 'reviewed remote version');
  s3.objects.get(key)!.meta.mtime = String(mtime + 100);
  const preview = await engine.analyze();
  assert.equal(preview.conflicts.length, 1);

  s3.putForeign(key, 'now older remote replacement');
  s3.objects.get(key)!.meta.mtime = String(mtime - 100);
  const { conflictResult } = await engine.executePreviewed(preview, [{
    path, choice: 'keep_newer', localMtime: mtime, remoteMtime: mtime + 100,
  }]);
  assert.equal(conflictResult?.downloaded, 0);
  assert.equal(conflictResult?.skipped.length, 1);
  assert.equal(vault.text(path), 'local copy');
  assert.equal(s3.text(key), 'now older remote replacement');
});

test('manual apply reports changes discovered after the preview as skipped', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  vault.edit('reviewed.md', 'reviewed');
  const preview = await engine.analyze();
  vault.edit('new.md', 'new change');
  const { result } = await engine.executePreviewed(preview, null);
  assert.deepEqual(result.skipped.map(item => item.path), ['new.md']);
  assert.equal(s3.text('vault/reviewed.md'), 'reviewed');
  assert.equal(s3.text('vault/new.md'), undefined);
});

test('a preview cannot approve removals that need a new mass-deletion confirmation', async () => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const engine = await makeDevice(s3, vault);
  vault.edit('keep.md', 'kept until after preview');
  vault.edit('remove.md', 'planned deletion');
  await sync(engine);
  vault.remove('remove.md');
  const preview = await engine.analyze();
  assert.equal(preview.deletions.length, 1);
  assert.equal(preview.massDeletion, false);
  vault.remove('keep.md');
  const { result } = await engine.executePreviewed(preview, null);
  assert.equal(result.deleted, 0);
  assert.deepEqual(result.skipped.map(item => item.path).sort(), ['keep.md', 'remove.md']);
  assert.equal(s3.text('vault/remove.md'), 'planned deletion');
});

for (const choice of ['keep_local', 'keep_remote', 'keep_newer'] as const) {
  test(`conflict resolution ${choice}: one version wins everywhere, and the next sync is clean`, async () => {
    const { s3, va, vb, A, B, plan } = await conflictSetup();
    const c = plan.conflicts[0];
    const { result, conflictResult } = await B.executePreviewed(plan, [
      { path: 'c.md', choice, localMtime: c.localMtime!, remoteMtime: c.remoteMtime! },
    ]);
    assert.deepEqual(conflictResult?.errors, []);
    assert.deepEqual(result.errors, []);
    tick();
    // A's edit is newer, so keep_newer behaves like keep_remote here.
    const winner = choice === 'keep_local' ? 'B version' : 'A version';
    assert.equal(vb.text('c.md'), winner);
    assert.equal(s3.text('vault/c.md'), winner);
    await sync(A); tick();
    assert.equal(va.text('c.md'), winner);
    assert.deepEqual(count((await sync(B)).plan), NO_CHANGES);
    assert.deepEqual(count((await sync(A)).plan), NO_CHANGES);
  });
}

test('conflict resolution keep_both: both versions end up on both devices', async () => {
  const { s3, va, vb, A, B, plan } = await conflictSetup();
  const c = plan.conflicts[0];
  const { conflictResult } = await B.executePreviewed(plan, [
    { path: 'c.md', choice: 'keep_both', localMtime: c.localMtime!, remoteMtime: c.remoteMtime! },
  ]);
  assert.equal(conflictResult?.conflictCopies, 1);
  tick();
  const copy = vb.notePaths().find(p => p.startsWith('c-conflict-'))!;
  assert.match(copy, /^c-conflict-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.md$/);
  assert.equal(vb.text('c.md'), 'B version');
  assert.equal(vb.text(copy), 'A version');
  assert.equal(s3.text('vault/c.md'), 'B version');
  assert.equal(s3.text(`vault/${copy}`), 'A version');
  await sync(A); tick();
  assert.equal(va.text('c.md'), 'B version');
  assert.equal(va.text(copy), 'A version');
  assert.deepEqual(count((await sync(B)).plan), NO_CHANGES);
  assert.deepEqual(count((await sync(A)).plan), NO_CHANGES);
});

test('keep both leaves the original remote version in place if the new copy cannot be verified', async () => {
  const { s3, vb, B, plan } = await conflictSetup();
  s3.dropPut = key => key.startsWith('vault/c-conflict-');
  const c = plan.conflicts[0];
  const { conflictResult } = await B.executePreviewed(plan, [
    { path: 'c.md', choice: 'keep_both', localMtime: c.localMtime!, remoteMtime: c.remoteMtime! },
  ]);
  assert.equal(conflictResult?.errors.length, 1);
  assert.equal(conflictResult?.conflictCopies, 0);
  assert.equal(s3.text('vault/c.md'), 'A version');
  const copy = vb.notePaths().find(path => path.startsWith('c-conflict-'))!;
  assert.equal(vb.text(copy), 'A version');
});

test('excluded files are never uploaded, downloaded or deleted', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('note.md', 'n');
  va.edit('scratch.tmp', 'local only');
  va.edit('videos/big.mp4', 'v');
  s3.putForeign('vault/remote.tmp', 'remote only');
  tick();
  const A = await makeDevice(s3, va, { excludePatterns: '*.tmp\nvideos/**' });
  const { plan } = await sync(A); tick();
  assert.equal(plan.excludedCount, 2);
  assert.deepEqual([...s3.objects.keys()].sort(), ['vault/note.md', 'vault/remote.tmp']);
  assert.equal(va.text('remote.tmp'), undefined);

  va.remove('scratch.tmp');
  s3.objects.delete('vault/remote.tmp');
  va.edit('remote.tmp', 'made locally');
  const second = await sync(A);
  assert.deepEqual(count(second.plan), NO_CHANGES);
  assert.equal(va.text('remote.tmp'), 'made locally');
});

test('the workspace files and the vault .trash are always excluded', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('note.md', 'n');
  s3.putForeign('vault/.obsidian/workspace.json', '{}');
  s3.putForeign('vault/.obsidian/workspace-mobile.json', '{}');
  s3.putForeign('vault/.trash/old.md', 'old');
  tick();
  const A = await makeDevice(s3, va);
  const { plan } = await sync(A);
  assert.equal(plan.downloads.length, 0);
  assert.equal(plan.uploads.length, 1);
});

test('a remote deletion is skipped if the remote copy changed after analysis', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('d.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  va.remove('d.md');
  const plan = await A.analyze();
  assert.equal(plan.deletions.length, 1);
  vb.edit('d.md', 'edited on B meanwhile'); tick();
  await sync(B); tick();
  const result = await A.executePlan(plan);
  assert.equal(result.deleted, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(s3.text('vault/d.md'), 'edited on B meanwhile');
  await sync(A);
  assert.equal(va.text('d.md'), 'edited on B meanwhile', 'restored on the next sync');
});

test('a local trash is skipped if the local file was edited after analysis', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  va.edit('d.md', 'v1');
  const A = await makeDevice(s3, va), B = await makeDevice(s3, vb);
  await sync(A); tick(); await sync(B); tick();
  va.remove('d.md');
  await sync(A); tick();
  const plan = await B.analyze();
  assert.equal(plan.localDeletions.length, 1);
  vb.edit('d.md', 'typed on B meanwhile'); tick();
  const result = await B.executePlan(plan);
  assert.equal(result.trashedLocally, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(vb.text('d.md'), 'typed on B meanwhile');
  await sync(B);
  assert.equal(s3.text('vault/d.md'), 'typed on B meanwhile', 're-uploaded on the next sync');
});

test('if the recovery copy cannot be made, the remote file is not deleted', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('keep.md', 'k');
  va.edit('d.md', 'precious');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  va.remove('d.md');
  s3.copyDown = true;
  const { result } = await sync(A); tick();
  assert.equal(result.deleted, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(s3.text('vault/d.md'), 'precious');
  assert.equal(s3.log.includes('DeleteObjectCommand'), false);

  s3.copyDown = false;
  assert.equal((await sync(A)).result.deleted, 1, 'retried on the next sync');
  assert.equal(s3.text(s3.trashCopies('vault/', 'd.md')[0]), 'precious');
});

test('a failed upload keeps the old sync state, so it is retried on the next sync', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  va.edit('u.md', 'v1');
  const A = await makeDevice(s3, va);
  await sync(A); tick();
  va.edit('u.md', 'v2'); tick();
  s3.putDown = true;
  const failed = await sync(A); tick();
  assert.equal(failed.result.errors.length, 1);
  s3.putDown = false;
  const retry = await sync(A);
  assert.equal(retry.plan.uploads.length, 1);
  assert.equal(s3.text('vault/u.md'), 'v2');
});

test('sync state written for another bucket is not used', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault();
  for (let i = 1; i <= 6; i++) va.edit(`n${i}.md`, `c${i}`);
  const A = await makeDevice(s3, va, { bucket: 'one' });
  await sync(A); tick();
  const other = new FakeS3();
  const B = await makeDevice(other, va, { bucket: 'two' });
  const plan = await B.analyze();
  assert.equal(plan.trackedFileCount, 0);
  assert.equal(plan.localDeletions.length + plan.deletions.length, 0);
  assert.equal(plan.uploads.length, 6);
});

test('files of 50 MB and more go up as multipart uploads, intact and with their mtime', async () => {
  const s3 = new FakeS3();
  const va = new FakeVault(), vb = new FakeVault();
  const big = new Uint8Array(51 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 255;
  va.files.set('big.bin', { data: big, mtime: 1_700_000_123_000 });
  const A = await makeDevice(s3, va);
  const { result } = await sync(A); tick();
  assert.equal(result.uploaded, 1);
  assert.equal(s3.log.filter(n => n === 'UploadPartCommand').length, 11);
  const stored = s3.objects.get('vault/big.bin')!;
  assert.equal(stored.meta.mtime, '1700000123000');
  assert.equal(stored.body.byteLength, big.byteLength);
  assert.ok(stored.body.every((b, i) => b === big[i]));
  const B = await makeDevice(s3, vb);
  await sync(B);
  assert.equal(vb.files.get('big.bin')!.data.byteLength, big.byteLength);
});

test('retries: network errors are retried, auth errors are not', async () => {
  let calls = 0;
  const value = await withRetry(async () => {
    if (++calls < 3) throw Object.assign(new Error('Network error: reset'), { name: 'NetworkError' });
    return 'ok';
  }, { baseDelay: 1 });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(withRetry(async () => {
    calls++;
    throw Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  }, { baseDelay: 1 }), /denied/);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(withRetry(async () => {
    calls++;
    throw Object.assign(new Error('Network error: down'), { name: 'NetworkError' });
  }, { baseDelay: 1, maxRetries: 2 }));
  assert.equal(calls, 3);
});

test('at most 3 transfers run at once', async () => {
  const tm = new FileTransferManager(() => { throw new Error('unused'); }, 'b', '');
  let running = 0, peak = 0;
  const tasks = Array.from({ length: 10 }, () => async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise(r => setTimeout(r, 2));
    running--;
  });
  await tm.executeWithConcurrency(tasks, 3);
  assert.equal(peak, 3);
});
