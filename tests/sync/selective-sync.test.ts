import './setup-dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeS3, FakeVault, makeDevice, sync } from './fakes';

for (const group of ['syncCommunityPlugins', 'syncObsidianConfig'] as const) {
  test(`re-enabling ${group} compares against shared files afresh`, async () => {
    const s3 = new FakeS3();
    const desktop = new FakeVault();
    const android = new FakeVault();
    desktop.configDir = android.configDir = 'custom-config';
    const folder = group === 'syncCommunityPlugins' ? 'custom-config/plugins/example' : 'custom-config';
    const identical = `${folder}/identical.json`;
    const edited = `${folder}/edited.json`;
    const removedLocally = `${folder}/removed-locally.json`;
    const removedRemotely = `${folder}/removed-remotely.json`;
    for (const path of [identical, edited, removedLocally, removedRemotely, 'note.md']) {
      desktop.edit(path, 'original');
    }
    const desktopEngine = await makeDevice(s3, desktop);
    await sync(desktopEngine);
    await sync(await makeDevice(s3, android));

    // Re-enable after reopening the engine, even if no sync ran while off.
    await makeDevice(s3, android, { [group]: false });
    android.edit(edited, 'device edit');
    android.remove(removedLocally);
    desktop.remove(removedRemotely);
    await sync(desktopEngine);
    android.remove('note.md');

    const reopened = await makeDevice(s3, android, { [group]: true });
    const plan = await reopened.analyze();
    assert.deepEqual(plan.conflicts.map(action => action.path), [edited]);
    assert.ok(plan.unchanged.some(action => action.path === identical && action.untracked));
    assert.deepEqual(plan.downloads.map(action => action.path), [removedLocally]);
    assert.deepEqual(plan.uploads.map(action => action.path), [removedRemotely]);
    assert.deepEqual(plan.deletions.map(action => action.path), ['note.md']);
    assert.deepEqual(plan.localDeletions, []);

    const nextPlan = await (await makeDevice(s3, android)).analyze();
    assert.deepEqual(nextPlan.conflicts.map(action => action.path), [edited]);
    assert.ok(nextPlan.unchanged.some(action => action.path === identical && !action.untracked));
  });
}

test('re-enabling sync leaves tracked configuration omitted from the vault index alone', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const path = '.obsidian/app.json';
  s3.putForeign(`vault/${path}`, 'shared config');
  await sync(await makeDevice(s3, vault));
  await makeDevice(s3, vault, { syncObsidianConfig: false });
  vault.edit(path, 'local config');

  const { plan, result } = await sync(await makeDevice(s3, vault));
  assert.deepEqual(plan.unreadable, [path]);
  assert.equal(plan.downloads.length, 0);
  assert.equal(result.downloaded, 0);
  assert.equal(vault.text(path), 'local config');
  assert.equal(s3.text(`vault/${path}`), 'shared config');
});

for (const configDir of ['.obsidian', 'custom-config']) {
  for (const [syncCommunityPlugins, syncObsidianConfig] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]) {
    test(`device sync scope under ${configDir} (plugins: ${syncCommunityPlugins}, config: ${syncObsidianConfig})`, async () => {
      const s3 = new FakeS3();
      const makeVault = () => {
        const vault = new FakeVault();
        vault.configDir = configDir;
        return vault;
      };
      const desktop = makeVault();
      const android = makeVault();
      const secondDesktop = makeVault();
      const pluginFiles = [
        `${configDir}/plugins/example/main.js`,
        `${configDir}/plugins/example/data.json`,
        `${configDir}/community-plugins.json`,
      ];
      const configFiles = [`${configDir}/app.json`, `${configDir}/snippets/example.css`];
      const manualExclusion = `${configDir}/appearance.json`;
      const sharedFiles = [...pluginFiles, ...configFiles, manualExclusion, 'note.md'];
      for (const path of sharedFiles) {
        // The fake index hides dot folders. Model config already shared from a desktop.
        if (path.startsWith('.obsidian/')) s3.putForeign(`vault/${path}`, 'desktop');
        else desktop.edit(path, 'desktop');
      }
      await sync(await makeDevice(s3, desktop));
      await sync(await makeDevice(s3, android));
      for (const path of sharedFiles) assert.equal(android.text(path), 'desktop', path);

      const androidEngine = await makeDevice(s3, android, {
        syncCommunityPlugins,
        syncObsidianConfig,
        excludePatterns: manualExclusion,
      });
      const { plan } = await sync(androidEngine);
      const included = [
        ...(syncCommunityPlugins ? pluginFiles : []),
        ...(syncObsidianConfig ? configFiles : []),
        'note.md',
      ];
      assert.deepEqual([...plan.unchanged.map(action => action.path), ...plan.unreadable].sort(), included.sort());
      assert.equal(plan.trackedFileCount, included.length);

      // Edits and a local removal in excluded paths must stay device-local.
      for (const path of sharedFiles.filter(path => !included.includes(path))) {
        android.edit(path, 'android');
      }
      if (!syncCommunityPlugins) android.remove(pluginFiles[0]);
      android.edit('note.md', 'shared edit');
      const { result } = await sync(androidEngine);
      assert.equal(result.uploaded, 1);
      for (const path of sharedFiles.filter(path => !included.includes(path))) {
        assert.equal(android.text(path), !syncCommunityPlugins && path === pluginFiles[0] ? undefined : 'android', path);
      }

      const fresh = await sync(await makeDevice(s3, secondDesktop));
      assert.equal(fresh.result.downloaded, sharedFiles.length);
      for (const path of sharedFiles) {
        assert.equal(secondDesktop.text(path), path === 'note.md' ? 'shared edit' : 'desktop', path);
      }
    });
  }
}
