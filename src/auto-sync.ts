/**
 * Auto-Sync Manager
 *
 * Runs syncs automatically:
 * - after local file events (debounced: 3s quiet, 5s max wait)
 * - once when enabled (plugin start or toggle on)
 * - every N minutes, to pick up changes made on other devices
 * - when the app returns to the foreground or the network comes back: mobile
 *   systems (iOS especially) suspend timers and requests in the background
 *
 * Auto-sync pauses for conflicts, local removals inferred from missing
 * remote files, or a suspicious number of deletions.
 */

import type { Plugin, EventRef } from 'obsidian';
import { Notice } from 'obsidian';
import type { SyncEngine } from './sync-engine';
import type { AutoPauseReason } from './sync-status';
import { recoveryNotice } from './restore-trash';
import { logger } from './logger';

export class AutoSyncManager {
  private enabled = false;
  private paused = false;
  private autoPauseReason: AutoPauseReason | null = null;
  private isSyncing = false;
  private activeRun?: { stop: boolean };
  private rerunRequested = false;
  /** The current run is the one follow-up granted for skipped files. */
  private inSkipFollowUp = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollMinutes = 5;

  private eventRefs: EventRef[] = [];
  private lifecycleCleanup: Array<() => void> = [];

  private readonly DEBOUNCE_DELAY = 3000; // AUTO-03
  private readonly MAX_WAIT = 5000; // AUTO-04

  constructor(
    private plugin: Plugin,
    private getSyncEngine: () => SyncEngine | null,
    private onStatus: ((status: 'syncing' | 'synced' | 'error' | 'stopped', engine: SyncEngine, detail?: string) => void) | null,
    private onAutoPaused: (reason: AutoPauseReason, engine: SyncEngine, fullyChecked: boolean) => void,
    private onOutcome: (summary: string) => void = () => {},
    private onProgress: (done: number, total: number) => void = () => {},
  ) {}

  /**
   * Enable auto-sync (AUTO-01, AUTO-02). Call after the workspace layout is
   * ready, otherwise Obsidian's startup indexing fires a 'create' per file.
   */
  enable(): void {
    if (this.enabled) return;
    this.enabled = true;

    const vault = this.plugin.app.vault;
    const handler = () => this.scheduleSync();
    this.eventRefs.push(vault.on('create', handler));
    this.eventRefs.push(vault.on('modify', handler));
    this.eventRefs.push(vault.on('delete', handler));
    this.eventRefs.push(vault.on('rename', handler));

    this.startPolling();
    this.listenForResume();
    this.scheduleSync(); // catch up on whatever changed while Obsidian was closed
    logger.info('Auto-sync enabled');
  }

  disable(): void {
    if (this.activeRun) this.activeRun.stop = true;
    if (!this.enabled) return;
    this.enabled = false;
    this.eventRefs.forEach(ref => this.plugin.app.vault.offref(ref));
    this.eventRefs = [];
    this.lifecycleCleanup.forEach(remove => remove());
    this.lifecycleCleanup = [];
    this.stopPolling();
    this.clearTimers();
    this.rerunRequested = false;
    this.inSkipFollowUp = false;
    logger.info('Auto-sync disabled');
  }

  setPollInterval(minutes: number): void {
    this.pollMinutes = minutes;
    if (this.enabled) {
      this.stopPolling();
      this.startPolling();
    }
  }

  /** Pause by user request (PAUS-01, PAUS-02). */
  pause(reason: AutoPauseReason | null = null): void {
    if (this.activeRun) this.activeRun.stop = true;
    this.paused = true;
    this.autoPauseReason = reason;
    this.clearTimers();
    logger.info('Auto-sync paused');
  }

  /** Resume (PAUS-06: does not trigger an immediate sync). */
  resume(): void {
    const wasPaused = this.paused;
    this.paused = false;
    this.autoPauseReason = null;
    if (wasPaused) this.scheduleSync();
    logger.info('Auto-sync resumed');
  }

  isPaused(): boolean {
    return this.paused;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Why auto-sync paused itself, or null if running or paused by the user. */
  getAutoPauseReason(): AutoPauseReason | null {
    return this.autoPauseReason;
  }

  /**
   * Back in the foreground, or back online: sync soon. While suspended, the
   * poll timer did not fire and edits from other devices piled up; a request
   * cut off by the suspension has failed (or timed out) by now.
   */
  private listenForResume(): void {
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    if (doc) {
      const onVisibility = () => {
        if (doc.visibilityState === 'visible') {
          logger.info('App is in the foreground again; scheduling a sync');
          this.scheduleSync();
        }
      };
      doc.addEventListener('visibilitychange', onVisibility);
      this.lifecycleCleanup.push(() => doc.removeEventListener('visibilitychange', onVisibility));
    }
    if (win) {
      const onOnline = () => {
        logger.info('Network is back; scheduling a sync');
        this.scheduleSync();
      };
      win.addEventListener('online', onOnline);
      this.lifecycleCleanup.push(() => win.removeEventListener('online', onOnline));
    }
  }

  private startPolling(): void {
    if (this.pollMinutes > 0) {
      this.pollTimer = setInterval(() => this.scheduleSync(), this.pollMinutes * 60_000);
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleSync(): void {
    if (!this.enabled || this.paused) return;

    // Changes made while a sync runs are not lost: run once more afterwards.
    if (this.isSyncing) {
      this.rerunRequested = true;
      return;
    }

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => this.executeAutoSync(), this.MAX_WAIT);
    }
    this.debounceTimer = setTimeout(() => this.executeAutoSync(), this.DEBOUNCE_DELAY);
  }

  private autoPause(reason: AutoPauseReason, engine: SyncEngine, fullyChecked: boolean, message: string): void {
    if (engine === this.getSyncEngine()) {
      this.paused = true;
      this.autoPauseReason = reason;
      this.rerunRequested = false;
    }
    new Notice(message, 10000);
    logger.warn(message);
    this.onOutcome(message);
    this.onAutoPaused(reason, engine, fullyChecked);
  }

  /** AUTO-05: analyze and execute without a preview. */
  private async executeAutoSync(): Promise<void> {
    this.clearTimers();
    if (!this.enabled || this.paused || this.isSyncing) return;

    const syncEngine = this.getSyncEngine();
    if (!syncEngine) {
      logger.warn('Auto-sync: sync engine not available');
      return;
    }

    this.isSyncing = true;
    const run = { stop: false };
    this.activeRun = run;
    try {
      this.onStatus?.('syncing', syncEngine);
      const outcome = await syncEngine.syncAuto(
        (_path, done, total) => this.onProgress(done, total),
        () => run.stop,
      );
      const wasSkipFollowUp = this.inSkipFollowUp;
      this.inSkipFollowUp = false;

      if (outcome.kind === 'paused') {
        const result = outcome.result;
        const failed = result?.errors.length ?? 0;
        this.onOutcome(result
          ? `stopped: ${result.uploaded} uploaded, ${result.downloaded} downloaded, ${result.deleted + result.trashedLocally} deleted, ${failed} failed`
          : 'stopped before transfers');
        this.onStatus?.('stopped', syncEngine, failed ? `${failed} failed before stopping` : undefined);
        return;
      }

      if (outcome.kind === 'conflicts') {
        this.autoPause('conflicts', syncEngine, outcome.fullyChecked, 'Sync paused: conflicts detected. Choose Review sync in the plugin settings.');
        return;
      }
      if (outcome.kind === 'mass-deletion' || outcome.kind === 'remote-missing') {
        const message = outcome.kind === 'remote-missing'
          ? `Sync paused: ${outcome.count} tracked ${outcome.count === 1 ? 'file is' : 'files are'} missing from QStorage. Choose Review sync in the plugin settings.`
          : `Sync paused: it would delete ${outcome.count} files. Choose Review sync in the plugin settings.`;
        this.autoPause(
          outcome.kind, syncEngine, outcome.fullyChecked, message
        );
        return;
      }

      if (outcome.kind === 'nothing') {
        this.onOutcome(outcome.unreadable.length > 0
          ? `nothing to sync, ${outcome.unreadable.length} could not be checked`
          : 'nothing to sync');
        this.reportUnreadable(syncEngine, outcome.unreadable);
        return;
      }

      const { result } = outcome;
      const parts: string[] = [];
      if (result.uploaded > 0) parts.push(`${result.uploaded} uploaded`);
      if (result.downloaded > 0) parts.push(`${result.downloaded} downloaded`);
      if (result.deleted > 0) parts.push(`${result.deleted} deleted remotely`);
      if (result.trashedLocally > 0) parts.push(`${result.trashedLocally} deleted on this device`);
      if (result.errors.length > 0) {
        // On mobile there is no console: name the first failure in the notice.
        const first = result.errors[0];
        parts.push(`${result.errors.length} failed (${first.path}: ${first.error})`);
      }
      if (parts.length > 0) {
        const recovery = recoveryNotice(result.retainedRemotely);
        new Notice(`Auto-sync: ${parts.join(', ')}${recovery}`, recovery ? 10000 : 3000); // AUTO-08
      }
      if (result.skipped.length > 0) parts.push(`${result.skipped.length} skipped`);
      if (result.unreadable.length > 0) parts.push(`${result.unreadable.length} could not be checked`);
      const summary = parts.join(', ') || 'no changes';
      logger.info(`Auto-sync finished: ${summary}`);
      this.onOutcome(summary);

      // Files skipped because they changed mid-sync get one quick follow-up.
      // A skip that persists (a file iCloud has not downloaded yet) waits for
      // the next poll or file event instead of retrying every few seconds.
      if (result.skipped.length > 0 && !wasSkipFollowUp) {
        this.rerunRequested = true;
        this.inSkipFollowUp = true;
      }

      if (result.errors.length > 0) {
        this.onStatus?.('error', syncEngine, `${result.errors.length} file${result.errors.length !== 1 ? 's' : ''} failed`);
        for (const e of result.errors) logger.error(`${e.path}: ${e.error}`);
      } else if (result.skipped.length > 0) {
        this.onStatus?.('error', syncEngine, `${result.skipped.length} skipped. Run Sync Now to check again.`);
      } else {
        this.reportUnreadable(syncEngine, result.unreadable);
      }
    } catch (error: any) {
      const errorMessage = error?.message || 'Unknown error';
      this.inSkipFollowUp = false;
      new Notice(`Auto-sync error: ${errorMessage}`, 5000);
      this.onStatus?.('error', syncEngine, errorMessage);
      logger.error('Auto-sync error:', error);
      this.onOutcome(`failed: ${errorMessage}`);
    } finally {
      this.activeRun = undefined;
      this.isSyncing = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.scheduleSync();
      }
    }
  }

  /** Files that could not be checked must not read as "Synced". */
  private reportUnreadable(syncEngine: SyncEngine, unreadable: string[]): void {
    if (unreadable.length === 0) {
      this.onStatus?.('synced', syncEngine);
      return;
    }
    for (const p of unreadable) logger.warn(`Could not check ${p}; will retry next sync`);
    this.onStatus?.('error', syncEngine, `${unreadable.length} file${unreadable.length !== 1 ? 's' : ''} could not be checked`);
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
  }

  destroy(): void {
    this.disable();
    this.clearTimers();
  }
}
