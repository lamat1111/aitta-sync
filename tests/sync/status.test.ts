import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from 'obsidian';
import AittaPlugin from '../../src/main';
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
    const plugin = Object.assign(Object.create(AittaPlugin.prototype) as AittaPlugin, {
      app: { vault, workspace: { onLayoutReady() {} } },
      manifest: { id: 'aitta-sync', dir: '.obsidian/plugins/aitta-sync' },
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
  second.setManualActivity('syncing');
  second.setManualProgress('Applying file changes…', '2 of 3 files processed');
  assert.equal(second.getSyncStatus().label, 'Syncing…', 'manual activity is visible during a safety pause');
  assert.equal(second.getSyncStatus().manualProgress?.count, '2 of 3 files processed');
  assert.equal(second.getSyncStatus().review, true);
  const report = { summary: '2 uploaded, 0 downloaded, 1 file failed', needsAttention: true };
  second.rememberManualResult(second.syncEngine!, report);
  second.reportSyncProblem('1 file failed');
  second.setManualActivity();
  assert.equal(second.getSyncStatus().manualProgress, undefined);
  assert.equal(second.getSyncStatus().label, 'Sync needs attention');
  assert.match(second.getSyncStatus().pauseDetail!, /Auto-sync is still paused/);
  assert.equal(second.getSyncStatus().manualResult, report);
  second.markSuccessfulCheck('preview', second.syncEngine, true);
  assert.equal(second.getSyncStatus().label, 'Sync needs attention', 'a new preview does not resolve a failed run');
  assert.equal(second.getSyncStatus().review, true);
  assert.equal(second.getSyncStatus().lastCheckedAt, 1795900000000);
  second.settings.bucketPrefix = 'other/';
  await second.reinitializeSyncEngine();
  assert.equal(second.getSyncStatus().review, false);
  assert.equal(second.getSyncStatus().label, 'Ready to sync');
  assert.equal(second.getSyncStatus().manualResult, undefined);
  second.markSuccessfulCheck(false);
  second.settings.bucketPrefix = 'vault/';
  await second.reinitializeSyncEngine();
  assert.equal(second.getSyncStatus().review, true);
  second.markSuccessfulCheck(true, second.syncEngine, true);
  assert.equal(second.getSyncStatus().review, true, 'previewing changes does not resume auto-sync');
  const lastFullCheck = second.getSyncStatus().lastCheckedAt;
  (Date.now as unknown as { mock: { mockImplementation(f: () => number): void } }).mock.mockImplementation(() => 1795900600000);
  second.markSuccessfulCheck(true, second.syncEngine, false, true);
  assert.equal(second.getSyncStatus().review, false, 'a clean follow-up still lifts the pause');
  assert.equal(second.getSyncStatus().lastCheckedAt, lastFullCheck, 'a follow-up of a few files is not a full vault check');
  second.markSuccessfulCheck(true);
  assert.equal(second.getSyncStatus().lastCheckedAt, 1795900600000);
  assert.equal(second.getSyncStatus().review, false);
  assert.equal(second.autoSyncManager!.isPaused(), false);
});
