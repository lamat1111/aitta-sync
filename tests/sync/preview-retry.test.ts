import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { App } from 'obsidian';
import { Platform } from 'obsidian';
import AittaPlugin from '../../src/main';
import { DEFAULT_SETTINGS } from '../../src/settings';
import { SyncPreviewModal } from '../../src/sync-preview-modal';
import type { PreviewProgress, SyncEngine } from '../../src/sync-engine';

test('Retry reopens the sync preview after Obsidian finishes closing the error modal',
  async t => {
    const app = {} as App;
    const engine = {} as SyncEngine;
    const plugin = Object.assign(Object.create(AittaPlugin.prototype) as AittaPlugin, {
      app, syncEngine: engine, settings: { ...DEFAULT_SETTINGS }, reinitChain: Promise.resolve(),
    });
    const preview = new SyncPreviewModal(app, engine, plugin);
    Object.assign(plugin, { manualPreview: preview });

    const actions = new Map<string, () => void>();
    const element = {
      empty() {},
      createDiv: () => element,
      createEl: (_tag: string, { text }: { text: string }) => ({
        addEventListener: (_event: string, action: () => void) => actions.set(text, action),
      }),
    };
    Object.assign(preview, { contentEl: element });
    t.mock.method(preview, 'close', () => {
      setImmediate(() => preview.onClose());
    });
    const reopened = t.mock.method(SyncPreviewModal.prototype, 'open', () => {});

    Reflect.apply(Reflect.get(preview, 'renderResult'), preview, [
      { summary: 'Analysis failed: Network error', needsAttention: true },
    ]);
    const retry = actions.get('Review vault again');
    assert.ok(retry, 'the error preview offers a fresh vault review');
    retry();
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.equal(reopened.mock.callCount(), 1, 'Retry should open one new preview');
  });

test('approved sync explains the recheck and publishes failures after the modal is hidden', async t => {
  const mobile = Platform.isMobile;
  Object.assign(Platform, { isMobile: true });
  t.after(() => Object.assign(Platform, { isMobile: mobile }));
  const app = {} as App;
  const target = { bucket: 'bucket', prefix: 'vault/' };
  let progress!: (update: PreviewProgress) => void;
  type Outcome = Awaited<ReturnType<SyncEngine['executePreviewed']>>;
  let complete!: (outcome: Outcome) => void;
  const engine = {
    getTarget: () => target,
    executePreviewed: (_plan: unknown, _resolutions: unknown, onProgress: typeof progress) => {
      progress = onProgress;
      return new Promise<Outcome>(resolve => { complete = resolve; });
    },
  } as unknown as SyncEngine;
  const plugin = Object.assign(Object.create(AittaPlugin.prototype) as AittaPlugin, {
    app, syncEngine: engine, reinitChain: Promise.resolve(),
    settings: {
      ...DEFAULT_SETTINGS, bucketName: target.bucket, bucketPrefix: target.prefix,
      accessKeyId: 'fixture', secretAccessKey: 'fixture',
      syncStatusHistory: [{ ...target, pauseReason: 'mass-deletion' }],
    },
  });
  const preview = new SyncPreviewModal(app, engine, plugin);
  const rendered: string[] = [];
  const record = (options?: { text?: string }) => {
    if (options?.text) rendered.push(options.text);
  };
  const element = {
    empty() {},
    createDiv(options?: { text?: string }) { record(options); return this; },
    createEl(_tag: string, options?: { text?: string }) { record(options); return this; },
    setText() {}, addEventListener() {}, removeAttribute() {},
  };
  Object.assign(plugin, { manualPreview: preview });
  Object.assign(preview, {
    contentEl: element,
    plan: { uploads: Array(8).fill({ path: 'note.md' }), downloads: [{ path: 'download.md' }], deletions: [], localDeletions: [{ path: 'keep.md' }] },
    isOpen: true,
  });

  const execution = Reflect.apply(Reflect.get(preview, 'executeSyncWithResolutions'), preview, [null, true]);
  await Promise.resolve();
  assert.ok(rendered.includes('Sync approved'));
  assert.ok(rendered.includes('8 uploads, 1 download'));
  assert.ok(rendered.some(line => line.includes('as Obsidian indexes them')));
  assert.ok(rendered.some(line => line.includes('Closing the app stops sync. Reopen Obsidian and run Aitta Sync: Sync Now')));
  assert.ok(rendered.includes('Checking the vault for changes made since your review…'));
  progress({ stage: 'recheck', progress: { stage: 'timestamps', done: 75, total: 3098 } });
  assert.deepEqual(plugin.getSyncStatus().manualProgress, {
    stage: 'Checking the vault for changes made since your review…',
    count: '75 of 3098 QStorage timestamp checks complete',
  });
  preview.onClose();
  progress({ stage: 'apply', path: 'note.md', total: 1, done: 1, downloaded: 0, failed: 1 });
  assert.equal(plugin.getSyncStatus().manualProgress?.count, '1 of 1 processed · 0 downloaded · 1 failed');
  complete({
    conflictResult: null, keptLocally: 0,
    result: {
      uploaded: 0, downloaded: 0, deleted: 0, retainedRemotely: 0, trashedLocally: 0, conflicts: 0,
      errors: [{ path: 'note.md', error: 'Network error' }], skipped: [], unreadable: [], duplicateNames: [],
    },
  });
  await execution;
  assert.equal(plugin.getSyncStatus().busy, false);
  assert.equal(plugin.getSyncStatus().label, 'Sync needs attention');
  assert.equal(plugin.getSyncStatus().review, true);
  assert.equal(plugin.getSyncStatus().manualResult?.errors?.[0].path, 'note.md');
  const opened = t.mock.method(SyncPreviewModal.prototype, 'open', () => {});
  plugin.showManualResult();
  assert.equal(opened.mock.callCount(), 1);
});
