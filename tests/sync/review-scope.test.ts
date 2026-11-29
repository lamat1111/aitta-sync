import assert from 'node:assert/strict';
import { test } from 'node:test';
import AittaPlugin from '../../src/main';
import { DEFAULT_SETTINGS } from '../../src/settings';
import { SyncEngine } from '../../src/sync-engine';
import { clock, count, FakeS3, FakeVault, makeDevice, NO_CHANGES, tick } from './fakes';

test('approval and single-file follow-up check timestamps only for the reviewed batch', async t => {
  const vault = new FakeVault();
  const s3 = new FakeS3();
  const paths = Array.from({ length: 3098 }, (_, i) => `note-${i}.md`);
  for (const path of paths) {
    vault.edit(path, 'original');
    s3.putForeign(`vault/${path}`, 'original');
  }
  s3.onList = (prefix, token) => {
    const keys = [...s3.objects.keys()].filter(key => key.startsWith(prefix));
    const offset = Number(token ?? 0);
    const next = offset + 1000;
    return {
      Contents: keys.slice(offset, next).map(Key => {
        const object = s3.objects.get(Key)!;
        return { Key, Size: object.body.byteLength, LastModified: object.lastModified };
      }),
      NextContinuationToken: next < keys.length ? String(next) : undefined,
    };
  };
  const engine = await makeDevice(s3, vault, { remoteTrashRetention: 'forever' });
  await engine.analyze(); // Adopt the identical copies on this device.
  tick();
  const reviewed = paths.slice(0, 10);
  for (const path of reviewed) vault.edit(path, 'local edit');

  const send = s3.send.bind(s3);
  let heads: string[] = [];
  let lists = 0;
  t.mock.method(s3, 'send', async command => {
    const { Key } = command.input;
    if (command.constructor.name.startsWith('HeadObjectCommand')) heads.push(Key);
    if (command.constructor.name.startsWith('ListObjectsV2Command')) lists++;
    return send(command);
  });
  const measure = (stage: string) => {
    const measurement = { heads, lists };
    t.diagnostic(`${stage}: ${lists} LIST, ${heads.length} HEAD`);
    heads = [];
    lists = 0;
    return measurement;
  };
  const preview = await engine.analyze();
  const discovery = measure('Discovery');
  assert.equal(discovery.lists, 4);
  assert.equal(discovery.heads.length, paths.length);
  assert.deepEqual(preview.uploads.map(action => action.path), reviewed);

  tick();
  const stale = reviewed[0];
  s3.putForeign(`vault/${stale}`, 'concurrent remote edit');
  const { result } = await engine.executePreviewed(preview, null);
  const approval = measure('Approval including upload verification');
  assert.equal(result.uploaded, 9);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.skipped.map(action => action.path), [stale]);
  assert.equal(s3.text(`vault/${stale}`), 'concurrent remote edit');
  const followup = await engine.analyze(undefined, new Set([stale]));
  const followupReview = measure('Single-file follow-up review');
  assert.deepEqual(followup.conflicts.map(action => action.path), [stale]);
  const conflict = followup.conflicts[0];
  const { conflictResult } = await engine.executePreviewed(followup, [{
    path: stale, choice: 'keep_local', localMtime: conflict.localMtime!, remoteMtime: conflict.remoteMtime!,
  }]);
  const followupApply = measure('Single-file follow-up approval');
  assert.equal(conflictResult?.uploaded, 1);
  assert.equal(s3.text(`vault/${stale}`), 'local edit');

  const checkBounds = (counts: typeof approval, allowed: string[]) => {
    assert.ok(counts.lists <= 4, `unexpected repeated listings: ${counts.lists}`);
    assert.ok(counts.heads.length <= 4 * allowed.length, `too many HEADs: ${counts.heads.length}`);
    const keys = new Set(allowed.map(path => `vault/${path}`));
    assert.ok(counts.heads.every(key => keys.has(key)), 'all HEADs are for files under review');
  };
  checkBounds(approval, reviewed);
  checkBounds(followupReview, [stale]);
  checkBounds(followupApply, [stale]);
});

for (const configDir of ['.obsidian', 'device-config']) {
  test(`preview status writes leave remote settings and history alone under ${configDir}`, async t => {
    const vault = new FakeVault();
    vault.configDir = configDir;
    const s3 = new FakeS3();
    const pluginDir = `${configDir}/plugins/aitta-sync`;
    const settingsPath = `${pluginDir}/data.json`;
    const statePath = `${pluginDir}/sync-state.json`;
    const settings = { ...DEFAULT_SETTINGS, bucketName: 'bucket', bucketPrefix: 'vault/', remoteTrashRetention: 'forever' as const };
    const plugin = Object.assign(Object.create(AittaPlugin.prototype) as AittaPlugin, {
      app: { vault, fileManager: vault.fileManager }, settings, manifest: { id: 'aitta-sync' },
      saveSettings: () => vault.adapter.write(settingsPath, JSON.stringify(settings)),
    });
    vault.edit(settingsPath, '{}');
    s3.putForeign(`vault/${settingsPath}`, '{}');
    s3.putForeign(`vault/${statePath}`, 'foreign history');
    const files = Object.fromEntries([settingsPath, statePath].map(path => [path, {
      path, localMtime: clock.now, remoteMtime: clock.now, syncedAt: clock.now, hash: '', size: 2,
    }]));
    await vault.adapter.write(statePath, JSON.stringify({ target: 'bucket/vault/', version: 2, files, lastSyncedAt: clock.now }));
    vault.edit('new.md', 'new');
    const engine = new SyncEngine(plugin, () => s3 as never);
    await engine.initialize();
    const plan = await engine.analyze();
    tick();
    plugin.markSuccessfulCheck('preview', engine, true);
    const savedSettings = vault.text(settingsPath)!;
    assert.ok(JSON.parse(savedSettings).syncStatusHistory[0].changesPending);
    const { result } = await engine.executePreviewed(plan, null);
    t.diagnostic(`Status save with ${configDir}: ${result.uploaded} uploaded, ${result.skipped.length} skipped, ${result.unreadable.length} unreadable`);
    assert.deepEqual(count(plan), { ...NO_CHANGES, uploads: 1 });
    assert.equal(result.uploaded, 1);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.unreadable, []);
    assert.deepEqual(result.errors, []);
    assert.equal(vault.text(settingsPath), savedSettings);
    assert.ok(JSON.parse(vault.text(statePath)!).files['new.md']);
    assert.equal(s3.text(`vault/${settingsPath}`), '{}');
    assert.equal(s3.text(`vault/${statePath}`), 'foreign history');
  });
}
