/**
 * Auto-Sync Manager
 *
 * Runs syncs automatically:
 * - after local file events (debounced: 3s quiet, 5s max wait)
 * - once when enabled (plugin start or toggle on)
 * - every N minutes, to pick up changes made on other devices
 *
 * Auto-sync never executes a plan with conflicts or a suspicious number of
 * deletions; it pauses and asks the user to review via Sync Now.
 */

import type { Plugin, EventRef } from 'obsidian';
import { Notice } from 'obsidian';
import type { SyncEngine } from './sync-engine';
import type { SyncStatusBar } from './status-bar';

export type AutoPauseReason = 'conflicts' | 'mass-deletion';

export class AutoSyncManager {
  private enabled = false;
  private paused = false;
  private autoPauseReason: AutoPauseReason | null = null;
  private isSyncing = false;
  private rerunRequested = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollMinutes = 5;

  private eventRefs: EventRef[] = [];

  private readonly DEBOUNCE_DELAY = 3000; // AUTO-03
  private readonly MAX_WAIT = 5000; // AUTO-04

  constructor(
    private plugin: Plugin,
    private getSyncEngine: () => SyncEngine | null,
    private statusBar: SyncStatusBar | null,
    private onAutoPaused: (reason: AutoPauseReason) => void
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
    this.scheduleSync(); // catch up on whatever changed while Obsidian was closed
    console.log('[QStorage Sync] Auto-sync enabled');
  }

  disable(): void {
    if (!this.enabled) return;
    this.enabled = false;
    this.eventRefs.forEach(ref => this.plugin.app.vault.offref(ref));
    this.eventRefs = [];
    this.stopPolling();
    this.clearTimers();
    this.rerunRequested = false;
    console.log('[QStorage Sync] Auto-sync disabled');
  }

  setPollInterval(minutes: number): void {
    this.pollMinutes = minutes;
    if (this.enabled) {
      this.stopPolling();
      this.startPolling();
    }
  }

  /** Pause by user request (PAUS-01, PAUS-02). */
  pause(): void {
    this.paused = true;
    this.autoPauseReason = null;
    this.clearTimers();
    this.statusBar?.setStatus('paused');
    console.log('[QStorage Sync] Auto-sync paused');
  }

  /** Resume (PAUS-06: does not trigger an immediate sync). */
  resume(): void {
    this.paused = false;
    this.autoPauseReason = null;
    if (this.statusBar?.getStatus() === 'paused') {
      this.statusBar.setStatus('synced');
    }
    console.log('[QStorage Sync] Auto-sync resumed');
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

  private autoPause(reason: AutoPauseReason, message: string): void {
    this.paused = true;
    this.autoPauseReason = reason;
    this.rerunRequested = false;
    new Notice(message, 10000);
    this.statusBar?.setStatus('paused');
    this.onAutoPaused(reason);
  }

  /** AUTO-05: analyze and execute without a preview. */
  private async executeAutoSync(): Promise<void> {
    this.clearTimers();
    if (!this.enabled || this.paused || this.isSyncing) return;

    const syncEngine = this.getSyncEngine();
    if (!syncEngine) {
      console.warn('[QStorage Sync] Auto-sync: sync engine not available');
      return;
    }

    this.isSyncing = true;
    try {
      this.statusBar?.setStatus('syncing');
      const outcome = await syncEngine.syncAuto();

      if (outcome.kind === 'conflicts') {
        this.autoPause('conflicts', 'Sync paused: conflicts detected. Open Sync Now to resolve.');
        return;
      }
      if (outcome.kind === 'mass-deletion') {
        this.autoPause(
          'mass-deletion',
          `Sync paused: it would delete ${outcome.count} files. Open Sync Now to review before anything is deleted.`
        );
        return;
      }

      const time = this.statusBar?.formatLastSyncTime(Date.now()) ?? '';
      if (outcome.kind === 'nothing') {
        this.reportUnreadable(outcome.unreadable, time);
        return;
      }

      const { result } = outcome;
      const parts: string[] = [];
      if (result.uploaded > 0) parts.push(`${result.uploaded} uploaded`);
      if (result.downloaded > 0) parts.push(`${result.downloaded} downloaded`);
      if (result.deleted > 0) parts.push(`${result.deleted} deleted remotely`);
      if (result.trashedLocally > 0) parts.push(`${result.trashedLocally} moved to .trash`);
      if (result.errors.length > 0) {
        // On mobile there is no console: name the first failure in the notice.
        const first = result.errors[0];
        parts.push(`${result.errors.length} failed (${first.path}: ${first.error})`);
      }
      if (parts.length > 0) new Notice(`Auto-sync: ${parts.join(', ')}`, 3000); // AUTO-08

      if (result.skipped.length > 0) this.rerunRequested = true;

      if (result.errors.length > 0) {
        this.statusBar?.setStatus('error', `${result.errors.length} file${result.errors.length !== 1 ? 's' : ''} failed`);
        for (const e of result.errors) console.error(`[QStorage Sync] ${e.path}: ${e.error}`);
      } else {
        this.reportUnreadable(result.unreadable, time);
      }
    } catch (error: any) {
      const errorMessage = error?.message || 'Unknown error';
      new Notice(`Auto-sync error: ${errorMessage}`, 5000);
      this.statusBar?.setStatus('error', errorMessage.length > 30 ? errorMessage.substring(0, 30) + '...' : errorMessage);
      console.error('[QStorage Sync] Auto-sync error:', error);
    } finally {
      this.isSyncing = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        this.scheduleSync();
      }
    }
  }

  /** Files that could not be checked must not read as "Synced". */
  private reportUnreadable(unreadable: string[], time: string): void {
    if (unreadable.length === 0) {
      this.statusBar?.setStatus('synced', time);
      return;
    }
    for (const p of unreadable) console.warn(`[QStorage Sync] Could not check ${p}; will retry next sync`);
    this.statusBar?.setStatus('error', `${unreadable.length} file${unreadable.length !== 1 ? 's' : ''} could not be checked`);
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
