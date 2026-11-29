import { Plugin, Notice, Platform, addIcon } from 'obsidian';
import { AITTA_ICON_ID, AITTA_ICON_SVG } from './icon';
import { AittaSettings, DEFAULT_SETTINGS, AittaSettingTab } from './settings';
import { SyncEngine } from './sync-engine';
import { SyncPreviewModal, type SyncReport } from './sync-preview-modal';
import { openTrashRecovery } from './restore-trash-modal';
import { RESTORE_COMMAND } from './restore-trash';
import { SyncStatusBar } from './status-bar';
import { AutoSyncManager } from './auto-sync';
import { normalizeBucketPrefix } from './qstorage-client';
import { logger } from './logger';
import { syncStatusLabel, type SyncActivity, type SyncStatusHistory } from './sync-status';
import type { LastSyncInfo } from './diagnostics';
import { CredentialStorage } from './credential-storage';

const REINIT_DELAY_MS = 1000;
const SYNC_DRAIN = Symbol.for('aitta-sync.drain');
type VaultWithDrain = Plugin['app']['vault'] & { [SYNC_DRAIN]?: Promise<void> };

export default class AittaPlugin extends Plugin {
  settings!: AittaSettings;
  syncEngine: SyncEngine | null = null;
  statusBar: SyncStatusBar | null = null;
  autoSyncManager: AutoSyncManager | null = null;
  /** Shown in the diagnostic report. In memory only: resets when Obsidian restarts. */
  lastSync: LastSyncInfo | null = null;

  private settingTab: AittaSettingTab | null = null;
  private manualPreview: SyncPreviewModal | null = null;
  private manualActivity?: SyncActivity;
  private manualProgress?: { stage: string; count?: string };
  private manualResult?: { target: { bucket: string; prefix: string }; report: SyncReport };
  private autoSyncRunning = false;
  private autoProgress?: { done: number; total: number };
  private syncError?: string;
  private saveChain: Promise<void> = Promise.resolve();
  private credentials!: CredentialStorage;
  private unloaded = false;

  private reinitTimer: ReturnType<typeof setTimeout> | null = null;
  private reinitChain: Promise<void> = Promise.resolve();

  isConfigured(): boolean {
    const s = this.settings;
    return Boolean(s.accessKeyId.trim() && s.secretAccessKey.trim() && s.bucketName.trim());
  }

  async onload() {
    await (this.app.vault as VaultWithDrain)[SYNC_DRAIN];
    await this.loadSettings();
    this.settingTab = new AittaSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    if (Platform.isDesktopApp) {
      this.statusBar = new SyncStatusBar(this, () => {
        (this.app as any).setting.open();
        (this.app as any).setting.openTabById(this.manifest.id);
      });
    }

    this.autoSyncManager = new AutoSyncManager(
      this,
      () => this.syncEngine,
      (status, engine, detail) => {
        if (this.unloaded) return;
        this.autoSyncRunning = status === 'syncing';
        this.autoProgress = undefined;
        if (status === 'syncing' || status === 'stopped') this.syncError = detail;
        if (status === 'synced') this.markSuccessfulCheck(false, engine);
        if (status === 'error' && this.matchesCurrentTarget(engine.getTarget())) this.syncError = detail;
        this.refreshSyncStatus();
      },
      (reason, engine, fullyChecked) => {
        if (this.unloaded) return;
        this.autoSyncRunning = false;
        this.autoProgress = undefined;
        const target = engine.getTarget();
        this.manualResult = undefined;
        this.updateHistory({
          ...target, ...this.historyFor(target),
          ...(fullyChecked ? { lastCheckedAt: Date.now(), changesPending: true } : {}),
          pauseReason: reason,
        });
        if (this.matchesCurrentTarget(target)) {
          this.syncError = undefined;
          this.configureAutoSync();
        }
        this.persistSyncStatus();
        this.refreshSyncStatus();
      },
      summary => this.recordSync('auto', summary),
      (done, total) => {
        if (this.unloaded) return;
        if (this.autoProgress?.done === done && this.autoProgress.total === total) return;
        this.autoProgress = { done, total };
        this.refreshSyncStatus();
      },
    );
    this.refreshSyncStatus();
    this.autoSyncManager.setPollInterval(this.settings.pullIntervalMinutes);

    addIcon(AITTA_ICON_ID, AITTA_ICON_SVG);
    this.addRibbonIcon(AITTA_ICON_ID, 'Aitta Sync', () => this.triggerSync()); // MSYN-01
    this.addCommand({ id: 'sync-now', name: 'Sync Now', callback: () => this.triggerSync() });
    this.addCommand({ id: 'restore-deleted-file', name: RESTORE_COMMAND, callback: async () => {
      await this.flushReinitialize();
      const engine = this.syncEngine;
      if (!engine) {
        new Notice(this.isConfigured() ? 'Aitta is still starting, try again in a moment' : 'Configure QStorage credentials first');
        return;
      }
      await openTrashRecovery(this.app, engine, async () => {
        await this.flushReinitialize();
        return this.syncEngine === engine;
      });
    } });

    // Start syncing only after the vault index is loaded: before that, the
    // vault fires a 'create' event per file and getFiles() can be incomplete.
    this.app.workspace.onLayoutReady(() => {
      void this.reinitializeSyncEngine();
    });
  }

  onunload() {
    this.unloaded = true;
    if (this.reinitTimer) clearTimeout(this.reinitTimer);
    const preview = this.manualPreview;
    this.manualPreview = null;
    preview?.close();
    this.autoSyncManager?.destroy();
    this.statusBar?.destroy();
    this.drainEngine(this.syncEngine);
  }

  private drainEngine(engine: SyncEngine | null): void {
    if (!engine) return;
    const vault = this.app.vault as VaultWithDrain;
    const drain = engine.stop();
    vault[SYNC_DRAIN] = drain;
    void drain.finally(() => {
      if (vault[SYNC_DRAIN] === drain) delete vault[SYNC_DRAIN];
    });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.credentials = new CredentialStorage(this.app);
    await this.credentials.load(this.settings, data => this.saveData(data));
  }

  get credentialStorageMessage(): string {
    if (this.credentials.migrationPending) {
      return 'Keys saved in Obsidian. Fully quit and reopen Obsidian once so Aitta can verify the keys and remove the old copy from this vault.';
    }
    if (this.credentials.readFailed) {
      return 'Aitta could not read your saved keys. Restart Obsidian to retry, or enter and save the keys again.';
    }
    return 'Save your keys in Obsidian on this device.';
  }

  saveCredentials(accessKeyId: string, secretAccessKey: string): void {
    this.credentials.change(this.settings, { accessKeyId, secretAccessKey });
  }

  async saveSettings() {
    const saving = this.saveChain.then(() => this.saveData(this.credentials.settingsData(this.settings)));
    this.saveChain = saving.catch(() => {});
    await saving;
  }

  /** Rebuild the engine shortly after the user stops typing in a connection field. */
  scheduleReinitialize(onDone?: () => void): void {
    if (this.reinitTimer) clearTimeout(this.reinitTimer);
    this.autoSyncManager?.disable();
    this.syncError = undefined;
    this.reinitTimer = setTimeout(() => {
      this.reinitTimer = null;
      void this.reinitializeSyncEngine().then(() => onDone?.());
    }, REINIT_DELAY_MS);
    this.refreshSyncStatus();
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
      this.syncError = 'Initialization failed';
      this.refreshSyncStatus();
    });
    return this.reinitChain;
  }

  private async doReinitialize(): Promise<void> {
    if (this.unloaded) return;
    const oldEngine = this.syncEngine;
    const oldPrefix = oldEngine ? oldEngine.getPrefix() : null;

    this.autoSyncManager?.disable();
    if (oldEngine) {
      // Let an in-flight sync finish before swapping engines.
      await oldEngine.runExclusive(async () => undefined);
      oldEngine.destroy();
    }
    if (this.unloaded) return;
    this.syncEngine = null;
    this.manualResult = undefined;
    this.syncError = undefined;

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
    if (settingsChanged) this.persistSyncStatus();

    if (!this.isConfigured()) {
      this.refreshSyncStatus();
      return;
    }

    const engine = new SyncEngine(this);
    await engine.initialize();
    if (this.unloaded) {
      engine.destroy();
      return;
    }
    this.syncEngine = engine;
    this.configureAutoSync();
    this.refreshSyncStatus();
  }

  private currentTarget() {
    return { bucket: this.settings.bucketName.trim(), prefix: normalizeBucketPrefix(this.settings.bucketPrefix) };
  }

  private matchesCurrentTarget(target?: { bucket: string; prefix: string }): boolean {
    const current = this.currentTarget();
    return target?.bucket === current.bucket && target.prefix === current.prefix;
  }

  private historyFor(target: { bucket: string; prefix: string }) {
    return this.settings.syncStatusHistory?.find(history => history.bucket === target.bucket && history.prefix === target.prefix);
  }

  private updateHistory(history: SyncStatusHistory): void {
    this.settings.syncStatusHistory = [
      ...(this.settings.syncStatusHistory ?? []).filter(entry => entry.bucket !== history.bucket || entry.prefix !== history.prefix),
      history,
    ];
  }

  getSyncStatus() {
    const configured = this.isConfigured();
    const history = configured ? this.historyFor(this.currentTarget()) : undefined;
    const paused = this.settings.autoSyncPaused;
    let activity = this.manualActivity;
    if (this.autoSyncRunning && !activity) {
      if (!this.settings.autoSyncEnabled) activity = 'stopping';
      else if (paused) activity = 'pausing';
      else activity = this.autoProgress ? 'syncing' : 'checking';
    }
    const error = configured ? this.syncError : undefined;
    return {
      label: syncStatusLabel(configured, history, this.settings.autoSyncEnabled && this.settings.autoSyncPaused, activity, error),
      review: Boolean(history?.pauseReason),
      lastCheckedAt: history?.lastCheckedAt,
      busy: Boolean(activity),
      error,
      pauseDetail: history?.pauseReason && error && !activity
        ? 'Auto-sync is still paused. Review sync to try again.'
        : undefined,
      manualProgress: this.manualProgress,
      manualResult: configured && this.syncEngine && this.matchesCurrentTarget(this.manualResult?.target)
        ? this.manualResult?.report
        : undefined,
      progress: this.autoProgress,
      autoSyncRunning: this.autoSyncRunning,
      lastAutoOutcome: this.lastSync?.trigger === 'auto' ? this.lastSync.summary : undefined,
    };
  }

  private refreshSyncStatus(): void {
    this.statusBar?.render(this.getSyncStatus());
    this.settingTab?.refreshSyncStatus();
  }

  private persistSyncStatus(): void {
    void this.saveSettings().catch(error => logger.error('Could not save sync settings:', error));
  }

  private configureAutoSync(): void {
    const manager = this.autoSyncManager;
    if (!manager) return;
    const reason = this.historyFor(this.currentTarget())?.pauseReason;
    if (reason || this.settings.autoSyncPaused) manager.pause(reason);
    else if (manager.isPaused()) manager.resume();
    if (this.settings.autoSyncEnabled && !this.reinitTimer && this.matchesCurrentTarget(this.syncEngine?.getTarget())) manager.enable();
    else manager.disable();
  }

  async setAutoSyncEnabled(enabled: boolean): Promise<void> {
    this.settings.autoSyncEnabled = enabled;
    if (!enabled) this.settings.autoSyncPaused = false;
    this.configureAutoSync();
    this.refreshSyncStatus();
    await this.saveSettings();
  }

  async setAutoSyncPaused(paused: boolean): Promise<void> {
    this.settings.autoSyncPaused = paused;
    this.configureAutoSync();
    this.refreshSyncStatus();
    await this.saveSettings();
  }

  recordSync(trigger: 'manual' | 'auto', summary: string): void {
    this.lastSync = { at: Date.now(), trigger, summary };
  }

  markSuccessfulCheck(manual: boolean | 'preview', engine = this.syncEngine, changesPending = false, scoped = false): void {
    if (!engine) return;
    const target = engine.getTarget();
    const current = this.matchesCurrentTarget(target);
    const previous = this.historyFor(target);
    // Reviewing a pending plan does not clear a safety pause.
    const clearPause = manual === true && !changesPending;
    const resumed = clearPause && Boolean(previous?.pauseReason);
    this.updateHistory({
      ...target,
      // A follow-up of a few files says nothing about the rest of the vault,
      // so the last successful check stays the last full one.
      lastCheckedAt: scoped ? previous?.lastCheckedAt : Date.now(),
      changesPending,
      pauseReason: clearPause ? undefined : previous?.pauseReason,
    });
    if (current && manual !== 'preview') this.syncError = undefined;
    if (current && resumed) {
      this.configureAutoSync();
      if (!this.autoSyncManager?.isPaused() && this.settings.autoSyncEnabled) new Notice('Auto-sync resumed');
    }
    this.persistSyncStatus();
    this.refreshSyncStatus();
  }

  setManualActivity(activity?: SyncActivity): void {
    this.manualActivity = activity;
    this.manualProgress = undefined;
    this.refreshSyncStatus();
  }

  setManualProgress(stage: string, count?: string): void {
    if (this.unloaded || this.manualProgress?.stage === stage && this.manualProgress.count === count) return;
    this.manualProgress = { stage, count };
    this.refreshSyncStatus();
  }

  isCurrentSyncEngine(engine: SyncEngine): boolean {
    return !this.unloaded && this.syncEngine === engine && this.matchesCurrentTarget(engine.getTarget());
  }

  rememberManualResult(engine: SyncEngine, report: SyncReport): void {
    if (!this.isCurrentSyncEngine(engine)) return;
    this.manualResult = { target: engine.getTarget(), report };
    this.refreshSyncStatus();
  }

  showManualResult(): void {
    const report = this.getSyncStatus().manualResult;
    if (!report || !this.syncEngine || this.manualPreview) return;
    this.manualPreview = new SyncPreviewModal(this.app, this.syncEngine, this, report);
    this.manualPreview.open();
  }

  reportSyncProblem(detail: string): void {
    if (this.matchesCurrentTarget(this.syncEngine?.getTarget())) this.syncError = detail;
    this.refreshSyncStatus();
  }

  previewClosed(preview: SyncPreviewModal, retry = false): void {
    if (preview !== this.manualPreview) return;
    this.manualPreview = null;
    this.setManualActivity();
    if (retry) void this.triggerSync();
  }

  /** Open the sync preview modal. */
  async triggerSync(): Promise<void> {
    await this.flushReinitialize();
    if (this.manualPreview) return;
    if (!this.syncEngine) {
      new Notice(this.isConfigured() ? 'Aitta is still starting, try again in a moment' : 'Configure QStorage credentials first');
      return;
    }
    const remaining = this.manualResult?.report.followUpPaths;
    this.manualResult = undefined;
    this.manualPreview = new SyncPreviewModal(this.app, this.syncEngine, this, undefined, remaining?.length ? new Set(remaining) : undefined);
    this.manualPreview.open();
  }
}
