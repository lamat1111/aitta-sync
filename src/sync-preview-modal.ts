/**
 * Sync Preview Modal
 *
 * Shows sync analysis preview with expandable file lists,
 * executes sync with progress tracking, and displays summary notification.
 */

import { App, Modal, Notice } from 'obsidian';
import type QStorageSyncPlugin from './main';
import { SyncEngine } from './sync-engine';
import type { SyncPlan, SyncResult, ConflictResolution } from './sync-types';
import { ConflictResolutionModal } from './conflict-modal';

export class SyncPreviewModal extends Modal {
  private syncEngine: SyncEngine;
  private plugin: QStorageSyncPlugin;
  private plan: SyncPlan | null = null;
  private isExecuting = false;

  constructor(app: App, syncEngine: SyncEngine, plugin: QStorageSyncPlugin) {
    super(app);
    this.syncEngine = syncEngine;
    this.plugin = plugin;
  }

  async onOpen() {
    const { contentEl } = this;

    contentEl.empty();
    contentEl.addClass('qstorage-sync-preview');

    // Show loading state
    contentEl.createEl('h2', { text: 'Sync Preview' });
    const loadingEl = contentEl.createDiv({ cls: 'qstorage-sync-loading', text: 'Analyzing...' });

    try {
      // Analyze sync state
      this.plan = await this.syncEngine.analyze();

      // Remove loading indicator
      loadingEl.remove();

      // Render preview
      this.renderPreview(contentEl, this.plan);
    } catch (error: any) {
      loadingEl.remove();
      contentEl.createDiv({
        cls: 'qstorage-sync-error',
        text: `Analysis failed: ${error.message || 'Unknown error'}`,
      });

      // Show error notice
      new Notice(`Sync analysis failed: ${error.message || 'Unknown error'}`);

      // Add close button
      const buttonContainer = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
      buttonContainer.createEl('button', { text: 'Close' }).addEventListener('click', () => {
        this.close();
      });
    }
  }

  private renderPreview(containerEl: HTMLElement, plan: SyncPlan) {
    // Calculate total changes
    const totalChanges = plan.uploads.length + plan.downloads.length + plan.deletions.length;

    // Check if nothing to sync
    if (totalChanges === 0 && plan.conflicts.length === 0) {
      containerEl.createDiv({
        cls: 'qstorage-sync-summary',
        text: 'Everything is up to date',
      });

      // Only show Close button
      const buttonContainer = containerEl.createDiv({ cls: 'qstorage-sync-buttons' });
      buttonContainer.createEl('button', { text: 'Close' }).addEventListener('click', () => {
        this.close();
      });

      return;
    }

    // Summary line (MSYN-05)
    const summaryText = [
      plan.uploads.length > 0 ? `${plan.uploads.length} upload${plan.uploads.length !== 1 ? 's' : ''}` : '',
      plan.downloads.length > 0 ? `${plan.downloads.length} download${plan.downloads.length !== 1 ? 's' : ''}` : '',
      plan.conflicts.length > 0 ? `${plan.conflicts.length} conflict${plan.conflicts.length !== 1 ? 's' : ''}` : '',
    ]
      .filter(s => s !== '')
      .join(', ');

    containerEl.createDiv({
      cls: 'qstorage-sync-summary',
      text: summaryText,
    });

    // Expandable sections
    if (plan.uploads.length > 0) {
      this.renderSection(containerEl, 'Uploads', plan.uploads.length, plan.uploads.map(a => ({
        path: a.path,
        reason: a.reason,
      })), false);
    }

    if (plan.downloads.length > 0) {
      this.renderSection(containerEl, 'Downloads', plan.downloads.length, plan.downloads.map(a => ({
        path: a.path,
        reason: a.reason,
      })), false);
    }

    if (plan.conflicts.length > 0) {
      this.renderSection(containerEl, 'Conflicts', plan.conflicts.length, plan.conflicts.map(a => ({
        path: a.path,
        reason: a.reason,
      })), false, true);
    }

    if (plan.deletions.length > 0) {
      this.renderSection(containerEl, 'Deletions', plan.deletions.length, plan.deletions.map(a => ({
        path: a.path,
        reason: a.reason,
      })), false);
    }

    if (plan.excludedCount > 0) {
      this.renderSection(containerEl, 'Excluded', plan.excludedCount, [], true);
    }

    if (plan.unchanged.length > 0) {
      this.renderSection(containerEl, 'Unchanged', plan.unchanged.length, plan.unchanged.map(a => ({
        path: a.path,
        reason: a.reason,
      })), true);
    }

    // Buttons
    const buttonContainer = containerEl.createDiv({ cls: 'qstorage-sync-buttons' });

    const cancelButton = buttonContainer.createEl('button', { text: 'Cancel' });
    cancelButton.addEventListener('click', () => {
      this.close();
    });

    const proceedButton = buttonContainer.createEl('button', { text: 'Proceed' });
    proceedButton.addClass('mod-cta');
    proceedButton.addEventListener('click', () => {
      this.executeSyncPlan();
    });
  }

  private renderSection(
    containerEl: HTMLElement,
    title: string,
    count: number,
    files: Array<{ path: string; reason: string }>,
    collapsedByDefault: boolean,
    isConflict = false
  ) {
    const details = containerEl.createEl('details', { cls: 'qstorage-sync-section' });
    if (!collapsedByDefault) {
      details.setAttribute('open', '');
    }

    if (isConflict) {
      details.addClass('qstorage-sync-section-conflict');
    }

    details.createEl('summary', {
      text: `${title} (${count})`,
    });

    if (files.length > 0) {
      const fileList = details.createDiv({ cls: 'qstorage-sync-file-list' });

      for (const file of files) {
        const fileItem = fileList.createDiv({ cls: 'qstorage-sync-file-item' });
        fileItem.createDiv({ cls: 'qstorage-sync-file-path', text: file.path });
        fileItem.createDiv({ cls: 'qstorage-sync-file-reason', text: file.reason });
      }
    }
  }

  private async executeSyncPlan() {
    if (!this.plan || this.isExecuting) {
      return;
    }

    // Check for conflicts (CONF-R03: conflicts open resolution modal)
    if (this.plan.conflicts.length > 0) {
      // Open conflict resolution modal
      new ConflictResolutionModal(this.app, this.plan.conflicts, async (resolutions: ConflictResolution[]) => {
        // User has resolved conflicts, now execute with resolutions
        await this.executeSyncWithResolutions(resolutions);
      }).open();
      return;
    }

    // No conflicts, proceed directly
    await this.executeSyncWithResolutions(null);
  }

  private async executeSyncWithResolutions(resolutions: ConflictResolution[] | null) {
    if (!this.plan || this.isExecuting) {
      return;
    }

    this.isExecuting = true;

    const { contentEl } = this;
    contentEl.empty();

    // Show progress UI
    contentEl.createEl('h2', { text: 'Syncing...' });

    const progressContainer = contentEl.createDiv({ cls: 'qstorage-sync-progress' });
    const counterEl = progressContainer.createDiv({ cls: 'qstorage-sync-progress-counter' });
    const fileEl = progressContainer.createDiv({ cls: 'qstorage-sync-progress-file' });

    // Calculate total operations
    const normalOpsTotal = this.plan.uploads.length + this.plan.downloads.length + this.plan.deletions.length;
    const conflictOpsTotal = resolutions ? resolutions.length : 0;
    const total = normalOpsTotal + conflictOpsTotal;
    let done = 0;

    // Progress callback
    const onProgress = (currentFile: string, doneCount: number) => {
      done = doneCount;
      counterEl.setText(`${done} / ${total}`);
      fileEl.setText(currentFile);
    };

    try {
      let conflictResult: { uploaded: number; downloaded: number; conflictCopies: number; errors: Array<{ path: string; error: string }> } | null = null;

      // First execute conflict resolutions if any
      if (resolutions && resolutions.length > 0) {
        conflictResult = await this.syncEngine.executeConflictResolutions(resolutions, onProgress);
      }

      // Then execute normal plan (uploads, downloads, deletions)
      const result: SyncResult = await this.syncEngine.executePlan(this.plan, (currentFile: string, doneCount: number) => {
        // Offset done count by conflict operations
        onProgress(currentFile, conflictOpsTotal + doneCount);
      });

      // Show combined summary notification
      let summaryMessage = `Synced: ${result.uploaded + (conflictResult?.uploaded || 0)} uploaded, ${result.downloaded + (conflictResult?.downloaded || 0)} downloaded`;
      if (result.deleted > 0) {
        summaryMessage += `, ${result.deleted} deleted`;
      }
      if (conflictResult && conflictResult.conflictCopies > 0) {
        summaryMessage += `, ${conflictResult.conflictCopies} conflict${conflictResult.conflictCopies !== 1 ? 's' : ''} resolved`;
      }

      const totalErrors = result.errors.length + (conflictResult?.errors.length || 0);
      if (totalErrors > 0) {
        summaryMessage += ` (${totalErrors} error${totalErrors !== 1 ? 's' : ''})`;
      }

      new Notice(summaryMessage, 5000);

      // Update status bar on successful sync
      this.plugin.updateSyncStatus('synced');

      // Close modal
      this.close();
    } catch (error: any) {
      new Notice(`Sync failed: ${error.message || 'Unknown error'}`);

      // Update status bar on sync error
      this.plugin.updateSyncStatus('error', error.message || 'Sync failed');

      this.close();
    }
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}
