/**
 * Status Bar Component
 *
 * Manages the Obsidian status bar item to display current sync state.
 */

import type { Plugin } from 'obsidian';
import type { SyncStatus } from './sync-types';

/**
 * SyncStatusBar - manages status bar display and interactions
 */
export class SyncStatusBar {
  private statusBarEl: HTMLElement;
  private currentStatus: SyncStatus = 'not-configured';
  private onClickCallback: () => void;

  constructor(plugin: Plugin, onClickCallback: () => void) {
    this.onClickCallback = onClickCallback;

    // Create status bar item (STAT-01)
    this.statusBarEl = plugin.addStatusBarItem();

    // Add CSS class for styling
    this.statusBarEl.addClass('qstorage-status-bar');

    // Make it clickable
    this.statusBarEl.style.cursor = 'pointer';

    // Add click handler (STAT-03: clicking opens settings)
    this.statusBarEl.addEventListener('click', () => {
      this.onClickCallback();
    });

    // Initialize with default state
    this.setStatus('not-configured');
  }

  /**
   * Updates the status bar text and CSS classes based on current status
   *
   * @param status - The current sync status
   * @param detail - Optional detail message (timestamp for synced, file name for syncing, error message for error)
   */
  setStatus(status: SyncStatus, detail?: string): void {
    this.currentStatus = status;

    // Remove all previous status classes
    this.statusBarEl.removeClass(
      'qstorage-status-not-configured',
      'qstorage-status-synced',
      'qstorage-status-syncing',
      'qstorage-status-paused',
      'qstorage-status-error'
    );

    // Set text and class based on status
    let text: string;
    let cssClass: string;

    switch (status) {
      case 'not-configured':
        text = 'QSync: Not configured';
        cssClass = 'qstorage-status-not-configured';
        break;

      case 'synced':
        // STAT-04: show timestamp of last successful sync
        text = `QSync: Synced${detail ? ' ' + detail : ''}`;
        cssClass = 'qstorage-status-synced';
        break;

      case 'syncing':
        // STAT-05, STAT-07: show current activity
        text = `QSync: Syncing...${detail ? ' ' + detail : ''}`;
        cssClass = 'qstorage-status-syncing';
        break;

      case 'paused':
        // PAUS-03: show paused state
        text = 'QSync: Paused';
        cssClass = 'qstorage-status-paused';
        break;

      case 'error':
        text = `QSync: Error${detail ? ' - ' + detail : ''}`;
        cssClass = 'qstorage-status-error';
        break;

      default:
        text = 'QSync: Unknown';
        cssClass = 'qstorage-status-unknown';
    }

    this.statusBarEl.setText(text);
    this.statusBarEl.addClass(cssClass);
  }

  /**
   * Returns the current sync status
   *
   * @returns Current SyncStatus
   */
  getStatus(): SyncStatus {
    return this.currentStatus;
  }

  /**
   * Formats a timestamp for display in status bar (STAT-04)
   *
   * @param timestamp - Epoch milliseconds
   * @returns Formatted time string "at HH:MM"
   */
  formatLastSyncTime(timestamp: number): string {
    const date = new Date(timestamp);
    const hours = date.getHours();
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `at ${hours}:${minutes}`;
  }

  /**
   * Cleanup method to remove listeners and detach element
   */
  destroy(): void {
    // Remove click listener
    this.statusBarEl.removeEventListener('click', this.onClickCallback);

    // Detach from DOM
    this.statusBarEl.remove();
  }
}
