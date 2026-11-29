import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from 'obsidian';
import QStorageSyncPlugin from '../../src/main';
import { FakeVault } from './fakes';

test('a safety pause and successful check survive restart and remain scoped to the vault destination', async t => {
  const platform = Platform as { isDesktopApp: boolean };
  platform.isDesktopApp = false;
  t.after(() => { platform.isDesktopApp = true; });
  let saved = {
    accessKeyId: 'fixture', secretAccessKey: 'fixture', bucketName: 'bucket',
    bucketPrefix: 'vault/', autoSyncEnabled: true,
  };
  const launch = async () => {
    const vault = Object.assign(new FakeVault(), { on: () => ({}), offref: () => {} });
    const plugin = Object.assign(Object.create(QStorageSyncPlugin.prototype) as QStorageSyncPlugin, {
      app: { vault, workspace: { onLayoutReady() {} } },
      manifest: { id: 'obsidian-qstorage-sync', dir: '.obsidian/plugins/obsidian-qstorage-sync' },
      loadData: async () => structuredClone(saved),
      saveData: async (data: typeof saved) => { saved = structuredClone(data); },
      addSettingTab() {}, addRibbonIcon() {}, addCommand() {},
      manualPreview: null,
      reinitChain: Promise.resolve(),
      saveChain: Promise.resolve(),
    });
    await plugin.onload();
    await plugin.reinitializeSyncEngine();
    t.after(() => plugin.onunload());
    return plugin;
  };

  const first = await launch();
  assert.equal(first.getSyncStatus().label, 'Ready to sync');
  assert.equal(first.getSyncStatus().lastCheckedAt, undefined);
  t.mock.method(Date, 'now', () => 1795900000000);
  first.markSuccessfulCheck(true, first.syncEngine, true);
  assert.equal(first.getSyncStatus().label, 'Changes ready to review');
  first.syncEngine!.syncAuto = async () => {
    // The connection fields can change while a check for the old target is running.
    first.settings.bucketPrefix = 'other/';
    return { kind: 'mass-deletion', count: 12, fullyChecked: true };
  };
  await (first.autoSyncManager as any).executeAutoSync();
  assert.equal(first.getSyncStatus().review, false);
  first.settings.bucketPrefix = 'vault/';
  await first.saveSettings();
  assert.equal(first.getSyncStatus().review, true);
  first.onunload();

  const second = await launch();
  assert.equal(second.getSyncStatus().lastCheckedAt, 1795900000000);
  assert.equal(second.autoSyncManager!.getAutoPauseReason(), 'mass-deletion');
  assert.equal(second.getSyncStatus().label, 'Auto-sync paused: many deletions need review');
  second.reportSyncProblem('Analysis failed');
  assert.equal(second.getSyncStatus().review, true);
  assert.equal(second.getSyncStatus().lastCheckedAt, 1795900000000);
  second.settings.bucketPrefix = 'other/';
  await second.reinitializeSyncEngine();
  assert.equal(second.getSyncStatus().review, false);
  assert.equal(second.getSyncStatus().label, 'Ready to sync');
  second.markSuccessfulCheck(false);
  second.settings.bucketPrefix = 'vault/';
  await second.reinitializeSyncEngine();
  assert.equal(second.getSyncStatus().review, true);
  second.markSuccessfulCheck(true, second.syncEngine, true);
  assert.equal(second.getSyncStatus().review, true, 'previewing changes does not resume auto-sync');
  second.markSuccessfulCheck(true);
  assert.equal(second.getSyncStatus().review, false);
  assert.equal(second.autoSyncManager!.isPaused(), false);
});
