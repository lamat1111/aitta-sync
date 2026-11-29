import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { App } from 'obsidian';
import QStorageSyncPlugin from '../../src/main';
import { SyncPreviewModal } from '../../src/sync-preview-modal';
import type { SyncEngine } from '../../src/sync-engine';

test('Retry reopens the sync preview after Obsidian finishes closing the error modal',
  { todo: 'Android 16: the old preview is still registered when Retry calls triggerSync' },
  async t => {
    const app = {} as App;
    const engine = {} as SyncEngine;
    const plugin = Object.assign(Object.create(QStorageSyncPlugin.prototype) as QStorageSyncPlugin, {
      app, syncEngine: engine, reinitChain: Promise.resolve(),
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

    Reflect.apply(Reflect.get(preview, 'renderProblems'), preview, [
      'Analysis failed: Network error', [], [], [],
    ]);
    const retry = actions.get('Retry');
    assert.ok(retry, 'the error preview offers Retry');
    retry();
    await new Promise<void>(resolve => setImmediate(resolve));

    assert.equal(reopened.mock.callCount(), 1, 'Retry should open one new preview');
  });
