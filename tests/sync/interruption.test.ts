import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AutoSyncManager } from '../../src/auto-sync';
import { FakeS3, FakeVault, makeDevice, sync, tick } from './fakes';

const staging = '.obsidian/plugins/aitta-sync/.pending-downloads';

test('pausing during analysis stops the scan without applying any changes', async t => {
  const vault = new FakeVault();
  const storage = new FakeS3();
  vault.edit('a.md', 'first');
  vault.edit('b.md', 'second');
  const engine = await makeDevice(storage, vault);
  let stopped = false;
  const stat = vault.adapter.stat;
  const stats = t.mock.method(vault.adapter, 'stat', async (path: string) => {
    stopped = true;
    return stat(path);
  });
  const outcome = await engine.syncAuto(undefined, () => stopped);
  assert.equal(outcome.kind, 'paused');
  assert.equal(stats.mock.callCount(), 1);
  assert.equal(storage.objects.size, 0);
});

test('pausing auto-sync drains active files, saves their results, and resumes the remaining files', async t => {
  const vault = new FakeVault();
  const storage = new FakeS3();
  for (let i = 0; i < 6; i++) vault.edit(`note-${i}.md`, 'new note');
  const engine = await makeDevice(storage, vault);
  const progress: number[] = [];
  const statuses: string[] = [];
  let expectedTotal = 6;
  const manager = new AutoSyncManager(
    { app: { vault: Object.assign(vault, { on: () => ({}), offref: () => {} }) } } as any,
    () => engine, status => statuses.push(status), () => {}, undefined,
    (done, total) => {
      assert.equal(total, expectedTotal);
      progress.push(done);
      if (total === 6 && done === 1) manager.pause();
    },
  );
  t.after(() => manager.destroy());
  manager.enable();
  await (manager as any).executeAutoSync();
  assert.equal(statuses.at(-1), 'stopped');
  assert.equal(progress.at(-1), 3);
  assert.equal(storage.objects.size, 3);
  const restarted = await makeDevice(storage, vault);
  const afterPause = await restarted.analyze();
  assert.equal(afterPause.unchanged.filter(action => action.untracked).length, 0);
  assert.equal(afterPause.uploads.length, 3);
  expectedTotal = 3;
  manager.resume();
  await (manager as any).executeAutoSync();
  assert.equal(statuses.at(-1), 'synced');
  assert.equal(storage.objects.size, 6);
});

test('a partial staged download cannot truncate the current note', async t => {
  const storage = new FakeS3();
  const source = new FakeVault(), destination = new FakeVault();
  source.edit('note.md', 'original');
  const A = await makeDevice(storage, source), B = await makeDevice(storage, destination);
  await sync(A);
  await sync(B);
  tick();
  source.edit('note.md', 'replacement');
  await sync(A);
  const write = destination.adapter.writeBinary;
  t.mock.method(destination.adapter, 'writeBinary', async (path: string, bytes: ArrayBuffer) => {
    await write(path, bytes.slice(0, 2));
    throw new Error('simulated interrupted write');
  });
  const interrupted = await sync(B);
  assert.equal(interrupted.result.errors.length, 1);
  assert.equal(destination.text('note.md'), 'original');
  t.mock.restoreAll();
  const restarted = await makeDevice(storage, destination);
  assert.equal((await sync(restarted)).result.downloaded, 1);
  assert.equal(destination.text('note.md'), 'replacement');
});

test('restart restores a missing destination from its recovery copy before analyzing deletions', async () => {
  const storage = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'original');
  await sync(await makeDevice(storage, vault));
  const pending = `${staging}/write-1-test-1`;
  await vault.adapter.mkdir(staging);
  await vault.adapter.mkdir(pending);
  await vault.adapter.write(`${pending}/destination.json`, JSON.stringify('note.md'));
  await vault.adapter.write(`${pending}/original-mtime`, String((await vault.adapter.stat('note.md'))!.mtime));
  await vault.adapter.writeBinary(`${pending}/incoming`, new TextEncoder().encode('replacement').buffer);
  await vault.adapter.rename('note.md', `${pending}/original`);
  await vault.adapter.write(`${pending}/writing`, '');
  assert.equal(vault.text('note.md'), undefined);
  const restarted = await makeDevice(storage, vault);
  const plan = await restarted.analyze();
  assert.equal(plan.deletions.length, 0);
  assert.equal(vault.text('note.md'), 'original');
  assert.equal(await vault.adapter.exists(pending), false);
});

test('an ambiguous partial overwrite preserves the original and blocks sync on restart', async t => {
  const storage = new FakeS3();
  const source = new FakeVault(), destination = new FakeVault();
  source.edit('note.md', 'original');
  const A = await makeDevice(storage, source), B = await makeDevice(storage, destination);
  await sync(A);
  await sync(B);
  tick();
  source.edit('note.md', 'replacement');
  await sync(A);
  const write = destination.adapter.writeBinary;
  t.mock.method(destination.adapter, 'writeBinary', async (path: string, bytes: ArrayBuffer) => {
    await write(path, path === 'note.md' ? bytes.slice(0, 3) : bytes);
    if (path === 'note.md') throw new Error('process interrupted mid-write');
  });
  const { result } = await sync(B);
  assert.equal(result.errors.length, 1);
  t.mock.restoreAll();
  const { folders: [pending] } = await destination.adapter.list(staging);
  assert.equal(destination.text(`${pending}/original`), 'original');
  assert.equal(destination.text('note.md'), 'rep');
  const restarted = await makeDevice(storage, destination);
  await assert.rejects(restarted.analyze(), /interrupted write needs review/);
});

test('an overwrite completed before history was saved is adopted after restart', async t => {
  const storage = new FakeS3();
  const source = new FakeVault(), destination = new FakeVault();
  source.edit('note.md', 'original');
  const A = await makeDevice(storage, source), B = await makeDevice(storage, destination);
  await sync(A);
  await sync(B);
  tick();
  source.edit('note.md', 'replacement');
  await sync(A);
  const plan = await B.analyze();
  const write = destination.adapter.write;
  t.mock.method(destination.adapter, 'write', async (path: string, text: string) => {
    if (destination.text('note.md') === 'replacement') throw new Error('quit before history save');
    await write(path, text);
  });
  await assert.rejects(B.executePlan(plan), /quit before history save/);
  t.mock.restoreAll();
  const restarted = await makeDevice(storage, destination);
  const restartedPlan = await restarted.analyze();
  assert.equal(restartedPlan.conflicts.length, 0);
  assert.equal(restartedPlan.unchanged.length, 1);
});

test('a note missing from the Obsidian index is never treated as deleted while still on disk', async t => {
  const storage = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'original');
  const engine = await makeDevice(storage, vault);
  await sync(engine);
  t.mock.method(vault, 'getFiles', () => []);
  const plan = await engine.analyze();
  assert.equal(plan.deletions.length, 0);
  assert.deepEqual(plan.unreadable, ['note.md']);
});
