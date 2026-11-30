import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Platform } from 'obsidian';
import { ObsidianHttpHandler } from '../../src/obsidian-http-handler';
import { FakeS3, FakeVault, clock, makeDevice } from './fakes';

const oversized = 120 * 1024 * 1024;

function useAndroid(t: TestContext) {
  const before = { ...Platform };
  t.after(() => Object.assign(Platform, before));
  Object.assign(Platform, { isDesktopApp: false, isMobileApp: true, isAndroidApp: true });
}

test('Android reports an oversized remote file before starting its native download', async t => {
  useAndroid(t);
  const key = 'vault/large.bin';
  const storage = new FakeS3();
  const vault = new FakeVault();
  storage.putForeign(key, 'small stand-in for the native response');
  storage.onList = () => ({
    Contents: [{ Key: key, Size: oversized, LastModified: new Date(clock.now) }],
  });
  const engine = await makeDevice(storage, vault);

  const progress: Array<{ done: number; downloaded: number; failed: number }> = [];
  const { result } = await engine.executePreviewed(await engine.analyze(), null, update => {
    if (update.stage === 'apply') {
      const { done, downloaded, failed } = update;
      progress.push({ done, downloaded, failed });
    }
  });
  assert.deepEqual(progress, [
    { done: 0, downloaded: 0, failed: 0 },
    { done: 1, downloaded: 0, failed: 1 },
  ]);
  assert.equal(storage.gets, 0, 'the Android native transport must not receive an oversized GET');
  assert.equal(result.downloaded, 0);
  assert.match(result.errors.find(item => item.path === 'large.bin')?.error ?? '', /20 MiB Android download limit/);
  assert.equal(vault.files.has('large.bin'), false);
  assert.ok(storage.objects.has(key));
});

test('Android auto-sync checks the fresh HEAD, preserves history and downloads the next file', async t => {
  useAndroid(t);
  const storage = new FakeS3();
  const vault = new FakeVault();
  const large = 'vault/large.bin';
  storage.putForeign(large, 'original');
  const initial = await makeDevice(storage, vault);
  assert.equal((await initial.executePlan(await initial.analyze())).downloaded, 1);
  const statePath = '.obsidian/plugins/aitta-sync/sync-state.json';
  const before = JSON.parse(await vault.adapter.read(statePath)).files['large.bin'];

  storage.putForeign(large, 'replacement');
  storage.objects.get(large)!.lastModified = new Date(clock.now + 5000);
  storage.putForeign('vault/small.txt', 'still syncs');
  const send = storage.send.bind(storage);
  storage.send = async command => {
    const response = await send(command);
    if (command.constructor.name.startsWith('HeadObjectCommand') && command.input.Key === large) {
      return { ...response, ContentLength: oversized };
    }
    return response;
  };
  const engine = await makeDevice(storage, vault);
  const outcome = await engine.syncAuto();
  assert.equal(outcome.kind, 'synced');
  if (outcome.kind !== 'synced') return;
  assert.equal(outcome.result.downloaded, 1);
  assert.match(outcome.result.errors.find(item => item.path === 'large.bin')?.error ?? '', /20 MiB Android download limit/);
  assert.equal(storage.gets, 2, 'GETs were the original and the small file');
  assert.equal(new TextDecoder().decode(vault.files.get('large.bin')?.data), 'original');
  assert.equal(new TextDecoder().decode(storage.objects.get(large)?.body), 'replacement');
  assert.deepEqual(JSON.parse(await vault.adapter.read(statePath)).files['large.bin'], before);
  const restarted = await makeDevice(storage, vault);
  const nextPlan = await restarted.analyze();
  assert.deepEqual(nextPlan.downloads.map(action => action.path), ['large.bin']);
  assert.equal(nextPlan.unchanged.find(action => action.path === 'small.txt')?.untracked, undefined);
});

test('Android restore still recognizes trash removed after selection', async t => {
  useAndroid(t);
  const storage = new FakeS3();
  storage.androidHead = true;
  const key = 'vault/.trash/file.bin';
  storage.putForeign(key, 'recovery');
  const engine = await makeDevice(storage, new FakeVault());
  const [copy] = await engine.listTrashCopies();
  storage.objects.delete(key);

  assert.deepEqual(await engine.restoreTrashCopy(copy), { kind: 'missing' });
  assert.equal(storage.gets, 0);
});

test('Android protects conflict copies and trash restores before GET', async t => {
  useAndroid(t);
  const storage = new FakeS3();
  const vault = new FakeVault();
  const engine = await makeDevice(storage, vault);
  storage.putForeign('vault/conflict.bin', 'remote');
  storage.putForeign('vault/.trash/deleted.bin', 'recovery');
  await vault.createBinary('conflict.bin', new TextEncoder().encode('local').buffer);
  const send = storage.send.bind(storage);
  storage.send = async command => {
    const response = await send(command);
    return command.constructor.name.startsWith('HeadObjectCommand') ?
      { ...response, ContentLength: oversized } : response;
  };

  const [conflict] = (await engine.analyze()).conflicts;
  const result = await engine.executeConflictResolutions([{
    path: conflict.path, choice: 'keep_both',
    localMtime: conflict.localMtime!, remoteMtime: conflict.remoteMtime!,
  }]);
  assert.match(result.errors[0]?.error ?? '', /20 MiB Android download limit/);
  assert.equal(result.conflictCopies, 0);
  assert.equal(result.uploaded, 0);
  assert.equal(new TextDecoder().decode(vault.files.get('conflict.bin')?.data), 'local');
  assert.equal(new TextDecoder().decode(storage.objects.get('vault/conflict.bin')?.body), 'remote');

  const [copy] = await engine.listTrashCopies();
  await assert.rejects(engine.restoreTrashCopy(copy), /20 MiB Android download limit/);
  assert.equal(vault.files.has('deleted.bin'), false);
  assert.ok(storage.objects.has('vault/.trash/deleted.bin'));
  assert.equal(storage.gets, 0);
});

test('Android does not start a second native download while a timed-out GET is pending', async t => {
  useAndroid(t);
  const stub = require('obsidian');
  t.after(() => { stub.transport = null; });
  const ok = { status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0) };
  let finish!: (response: typeof ok) => void;
  const pending = new Promise<typeof ok>(resolve => { finish = resolve; });
  t.after(() => finish(ok));
  let calls = 0;
  stub.transport = () => ++calls === 1 ? pending : Promise.resolve(ok);
  const request = { method: 'GET', protocol: 'https:', hostname: 'test.example',
    path: '/bucket/file', headers: { 'if-match': '"tag"' } };

  await assert.rejects(new ObsidianHttpHandler(() => 1).handle(request), /no response/);
  const otherClient = new ObsidianHttpHandler();
  await assert.rejects(otherClient.handle(request), /earlier Android download/);
  assert.equal(calls, 1);
  await otherClient.handle({ ...request, method: 'HEAD' });
  finish(ok);
  await pending;
  await otherClient.handle(request);
  assert.equal(calls, 3);
});
