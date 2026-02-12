/**
 * Auto-Sync Manager
 *
 * Manages automatic synchronization triggered by file events in the vault.
 * Handles debouncing, pause/resume state, and conflict detection.
 */

import type { Plugin, EventRef } from 'obsidian';
import { Notice } from 'obsidian';
import type { SyncEngine } from './sync-engine';
import type { SyncStatusBar } from './status-bar';

/**
 * AutoSyncManager - manages file event listeners and auto-sync flow
 *
 * Core functionality:
 * - Listens to vault file events (create, modify, delete, rename)
 * - Debounces events with 3-second delay and 5-second max wait
 * - Supports pause/resume state control
 * - Auto-pauses when conflicts are detected
 * - Provides non-intrusive notifications
 */
export class AutoSyncManager {
  private plugin: Plugin;
  private getSyncEngine: () => SyncEngine | null;
  private statusBar: SyncStatusBar | null;
  private onConflictDetected: () => void;

  // State tracking
  private enabled: boolean = false;
  private paused: boolean = false;
  private isSyncing: boolean = false;

  // Timers
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;

  // Event references for cleanup
  private eventRefs: EventRef[] = [];

  // Configuration constants
  private readonly DEBOUNCE_DELAY = 3000; // 3 seconds (AUTO-03)
  private readonly MAX_WAIT = 5000; // 5 seconds max (AUTO-04)

  constructor(
    plugin: Plugin,
    getSyncEngine: () => SyncEngine | null,
    statusBar: SyncStatusBar | null,
    onConflictDetected: () => void
  ) {
    this.plugin = plugin;
    this.getSyncEngine = getSyncEngine;
    this.statusBar = statusBar;
    this.onConflictDetected = onConflictDetected;
  }

  /**
   * Enable auto-sync (AUTO-01, AUTO-02)
   *
   * Registers vault event listeners for file changes.
   */
  enable(): void {
    if (this.enabled) {
      return; // Already enabled
    }

    this.enabled = true;

    // Register vault event listeners
    const vault = this.plugin.app.vault;

    // Create event handler (all events call scheduleSync)
    const eventHandler = () => this.scheduleSync();

    // Register listeners for all file events
    this.eventRefs.push(vault.on('create', eventHandler));
    this.eventRefs.push(vault.on('modify', eventHandler));
    this.eventRefs.push(vault.on('delete', eventHandler));
    this.eventRefs.push(vault.on('rename', eventHandler));

    console.log('[QStorage Sync] Auto-sync enabled');
  }

  /**
   * Disable auto-sync
   *
   * Unregisters event listeners and clears pending timers.
   */
  disable(): void {
    if (!this.enabled) {
      return; // Already disabled
    }

    this.enabled = false;

    // Unregister all event listeners
    this.eventRefs.forEach(ref => this.plugin.app.vault.offref(ref));
    this.eventRefs = [];

    // Clear any pending timers
    this.clearTimers();

    console.log('[QStorage Sync] Auto-sync disabled');
  }

  /**
   * Pause auto-sync (PAUS-01, PAUS-02)
   *
   * Temporarily stops auto-sync from firing on file events.
   * Does not unregister listeners - events are still received but ignored.
   */
  pause(): void {
    this.paused = true;

    // Clear any pending timers (don't fire queued syncs)
    this.clearTimers();

    // Update status bar
    this.statusBar?.setStatus('paused');

    console.log('[QStorage Sync] Auto-sync paused');
  }

  /**
   * Resume auto-sync (PAUS-06)
   *
   * Re-enables auto-sync after being paused.
   * Does NOT trigger immediate sync (PAUS-06).
   */
  resume(): void {
    this.paused = false;

    // Update status bar (restore to last known good state)
    // Note: We don't know if we're synced or not, but the next sync will update this
    if (this.statusBar) {
      const currentStatus = this.statusBar.getStatus();
      // Only update if we're currently showing paused
      if (currentStatus === 'paused') {
        this.statusBar.setStatus('synced');
      }
    }

    console.log('[QStorage Sync] Auto-sync resumed');
  }

  /**
   * Check if auto-sync is paused
   */
  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Check if auto-sync is enabled
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Schedule a sync with debouncing (AUTO-03, AUTO-04)
   *
   * Called by file event handlers. Uses two timers:
   * - Debounce timer: Resets on each event, fires after 3s of inactivity
   * - Max wait timer: Ensures sync fires within 5s even if events keep coming
   */
  private scheduleSync(): void {
    // Don't schedule if disabled, paused, or already syncing
    if (!this.enabled || this.paused || this.isSyncing) {
      return;
    }

    // Clear existing debounce timer
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    // Start max wait timer if not already running
    // This ensures sync fires within 5s even if events keep coming
    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.executeAutoSync();
      }, this.MAX_WAIT);
    }

    // Start debounce timer (fires after 3s of inactivity)
    this.debounceTimer = setTimeout(() => {
      this.executeAutoSync();
    }, this.DEBOUNCE_DELAY);
  }

  /**
   * Execute auto-sync (AUTO-05)
   *
   * Runs the full sync flow: analyze, check for conflicts, execute.
   * Auto-pauses if conflicts are detected (AUTO-06).
   */
  private async executeAutoSync(): Promise<void> {
    // Clear both timers
    this.clearTimers();

    // Double-check state (might have been paused while timer was pending)
    if (this.paused || this.isSyncing) {
      return;
    }

    this.isSyncing = true;

    try {
      // Update status bar to show syncing
      this.statusBar?.setStatus('syncing');

      // Get sync engine
      const syncEngine = this.getSyncEngine();
      if (!syncEngine) {
        console.warn('[QStorage Sync] Auto-sync: sync engine not available');
        return;
      }

      // Run analysis
      const plan = await syncEngine.analyze();

      // Check for conflicts (AUTO-06)
      if (plan.conflicts.length > 0) {
        // Pause auto-sync
        this.paused = true;

        // Show notification
        new Notice(
          'Sync paused: conflicts detected. Open Sync Now to resolve.',
          10000
        );

        // Update status bar
        this.statusBar?.setStatus('paused');

        // Notify callback
        this.onConflictDetected();

        return; // Do not execute
      }

      // Check if there are any changes
      const totalChanges = plan.uploads.length + plan.downloads.length + plan.deletions.length;
      if (totalChanges === 0) {
        // No changes - update status bar with synced state
        if (this.statusBar) {
          const timestamp = this.statusBar.formatLastSyncTime(Date.now());
          this.statusBar.setStatus('synced', timestamp);
        }
        return;
      }

      // Execute sync plan (AUTO-05: skip preview)
      const result = await syncEngine.executePlan(plan);

      // Show success notification (AUTO-08: non-intrusive)
      const uploadCount = result.uploaded;
      const downloadCount = result.downloaded;
      const deleteCount = result.deleted;

      let message = 'Auto-sync: ';
      const parts: string[] = [];
      if (uploadCount > 0) parts.push(`${uploadCount} uploaded`);
      if (downloadCount > 0) parts.push(`${downloadCount} downloaded`);
      if (deleteCount > 0) parts.push(`${deleteCount} deleted`);

      message += parts.join(', ');
      new Notice(message, 3000);

      // Update status bar with synced state
      if (this.statusBar) {
        const timestamp = this.statusBar.formatLastSyncTime(Date.now());
        this.statusBar.setStatus('synced', timestamp);
      }
    } catch (error: any) {
      // AUTO-08: Show error as non-intrusive notification
      const errorMessage = error.message || 'Unknown error';
      new Notice(`Auto-sync error: ${errorMessage}`, 5000);

      // Update status bar
      const shortMessage = errorMessage.length > 30
        ? errorMessage.substring(0, 30) + '...'
        : errorMessage;
      this.statusBar?.setStatus('error', shortMessage);

      // Log full error to console
      console.error('[QStorage Sync] Auto-sync error:', error);
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * Clear all pending timers
   */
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

  /**
   * Cleanup - destroy the auto-sync manager
   */
  destroy(): void {
    this.disable();
    this.clearTimers();
  }
}
