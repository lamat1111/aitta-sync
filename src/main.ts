import { Plugin, Notice } from 'obsidian';
import { QStorageSyncSettings, DEFAULT_SETTINGS, QStorageSyncSettingTab } from './settings';
import { SyncEngine } from './sync-engine';
import { SyncPreviewModal } from './sync-preview-modal';
import { SyncStatusBar } from './status-bar';
import { AutoSyncManager } from './auto-sync';
import { normalizeBucketPrefix } from './qstorage-client';
import { logger } from './logger';
import type { LastSyncInfo } from './diagnostics';

const REINIT_DELAY_MS = 1000;

export default class QStorageSyncPlugin extends Plugin {
  settings!: QStorageSyncSettings;
  syncEngine: SyncEngine | null = null;
  statusBar: SyncStatusBar | null = null;
  autoSyncManager: AutoSyncManager | null = null;
  /** Shown in the diagnostic report. In memory only: resets when Obsidian restarts. */
  lastSync: LastSyncInfo | null = null;

  private reinitTimer: ReturnType<typeof setTimeout> | null = null;
  private reinitChain: Promise<void> = Promise.resolve();

  isConfigured(): boolean {
    const s = this.settings;
    return Boolean(s.accessKeyId.trim() && s.secretAccessKey.trim() && s.bucketName.trim());
  }

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new QStorageSyncSettingTab(this.app, this));

    this.statusBar = new SyncStatusBar(this, () => {
      (this.app as any).setting.open();
      (this.app as any).setting.openTabById(this.manifest.id);
    });
    this.statusBar.setStatus(this.isConfigured() ? 'synced' : 'not-configured');

    this.autoSyncManager = new AutoSyncManager(
      this,
      () => this.syncEngine,
      this.statusBar,
      () => {
        // Not persisted: after a restart auto-sync re-analyzes and pauses
        // again if the conflict or mass deletion is still there.
      },
      summary => this.recordSync('auto', summary)
    );
    this.autoSyncManager.setPollInterval(this.settings.pullIntervalMinutes);

    this.addRibbonIcon('refresh-cw', 'QStorage Sync', () => this.triggerSync()); // MSYN-01
    this.addCommand({ id: 'sync-now', name: 'Sync Now', callback: () => this.triggerSync() });

    // Start syncing only after the vault index is loaded: before that, the
    // vault fires a 'create' event per file and getFiles() can be incomplete.
    this.app.workspace.onLayoutReady(() => {
      void this.reinitializeSyncEngine();
    });
  }

  onunload() {
    if (this.reinitTimer) clearTimeout(this.reinitTimer);
    this.autoSyncManager?.destroy();
    this.statusBar?.destroy();
    this.syncEngine?.destroy();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /** Rebuild the engine shortly after the user stops typing in a connection field. */
  scheduleReinitialize(onDone?: () => void): void {
    if (this.reinitTimer) clearTimeout(this.reinitTimer);
    this.reinitTimer = setTimeout(() => {
      this.reinitTimer = null;
      void this.reinitializeSyncEngine().then(() => onDone?.());
    }, REINIT_DELAY_MS);
  }

  /** Apply a pending reinitialization now (e.g. when the settings tab closes). */
  flushReinitialize(): Promise<void> {
    if (!this.reinitTimer) return this.reinitChain;
    clearTimeout(this.reinitTimer);
    this.reinitTimer = null;
    return this.reinitializeSyncEngine();
  }

  /** Rebuild the sync engine from current settings. Calls are serialized. */
  reinitializeSyncEngine(): Promise<void> {
    this.reinitChain = this.reinitChain.then(() => this.doReinitialize()).catch(error => {
      logger.error('Failed to initialize sync engine:', error);
      this.statusBar?.setStatus('error', 'Initialization failed');
    });
    return this.reinitChain;
  }

  private async doReinitialize(): Promise<void> {
    const oldEngine = this.syncEngine;
    const oldPrefix = oldEngine ? oldEngine.getPrefix() : null;

    this.autoSyncManager?.disable();
    if (oldEngine) {
      // Let an in-flight sync finish before swapping engines.
      await oldEngine.runExclusive(async () => undefined);
      oldEngine.destroy();
    }
    this.syncEngine = null;

    // Normalize what was typed ("vault" -> "vault/").
    const newPrefix = normalizeBucketPrefix(this.settings.bucketPrefix);
    let settingsChanged = newPrefix !== this.settings.bucketPrefix;
    this.settings.bucketPrefix = newPrefix;

    // Remember the prefix the engine actually used, for the migration button.
    if (oldPrefix !== null && oldPrefix !== '' && oldPrefix !== newPrefix) {
      this.settings.previousBucketPrefix = oldPrefix;
      settingsChanged = true;
    }
    if (this.settings.previousBucketPrefix === newPrefix && newPrefix !== '') {
      this.settings.previousBucketPrefix = '';
      settingsChanged = true;
    }
    if (settingsChanged) await this.saveSettings();

    if (!this.isConfigured()) {
      this.statusBar?.setStatus('not-configured');
      return;
    }

    const engine = new SyncEngine(this);
    await engine.initialize();
    this.syncEngine = engine;
    this.statusBar?.setStatus('synced');

    if (this.settings.autoSyncEnabled && this.autoSyncManager) {
      if (this.settings.autoSyncPaused) {
        // Keep an existing pause (and its reason) as is.
        if (!this.autoSyncManager.isPaused()) this.autoSyncManager.pause();
      } else if (this.autoSyncManager.isPaused()) {
        this.autoSyncManager.resume();
      }
      this.autoSyncManager.enable();
      if (this.autoSyncManager.isPaused()) this.statusBar?.setStatus('paused');
    }
  }

  recordSync(trigger: 'manual' | 'auto', summary: string): void {
    this.lastSync = { at: Date.now(), trigger, summary };
  }

  /** After a successful manual sync, lift a pause that auto-sync imposed on itself. */
  async onManualSyncSucceeded(): Promise<void> {
    const manager = this.autoSyncManager;
    if (manager && manager.getAutoPauseReason() !== null) {
      manager.resume();
      this.settings.autoSyncPaused = false;
      await this.saveSettings();
      new Notice('Auto-sync resumed');
    }
  }

  updateSyncStatus(status: 'synced' | 'error', detail?: string): void {
    if (status === 'synced') {
      this.statusBar?.setStatus('synced', this.statusBar?.formatLastSyncTime(Date.now()) || '');
    } else {
      this.statusBar?.setStatus('error', detail);
    }
  }

  /** Open the sync preview modal. */
  async triggerSync(): Promise<void> {
    await this.flushReinitialize();
    if (!this.syncEngine) {
      new Notice(this.isConfigured() ? 'QStorage Sync is still starting, try again in a moment' : 'Configure QStorage credentials first');
      return;
    }
    new SyncPreviewModal(this.app, this.syncEngine, this).open();
  }
}
