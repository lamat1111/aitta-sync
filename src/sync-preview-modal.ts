/**
 * Sync Preview Modal
 *
 * Shows the sync plan with expandable file lists, executes it with progress
 * tracking, and reports a summary. A plan that deletes many files needs an
 * explicit confirmation before Proceed is enabled.
 */

import { App, Modal, Notice } from 'obsidian';
import type QStorageSyncPlugin from './main';
import type { SyncEngine } from './sync-engine';
import type { SyncPlan, ConflictResolution } from './sync-types';
import { ConflictResolutionModal } from './conflict-modal';
import { logger } from './logger';

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

export class SyncPreviewModal extends Modal {
  private plan: SyncPlan | null = null;
  private isExecuting = false;

  constructor(app: App, private syncEngine: SyncEngine, private plugin: QStorageSyncPlugin) {
    super(app);
  }

  async onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('qstorage-sync-preview');
    contentEl.createEl('h2', { text: 'Sync Preview' });
    const loadingEl = contentEl.createDiv({ cls: 'qstorage-sync-loading', text: 'Analyzing...' });

    try {
      this.plan = await this.syncEngine.analyze();
      loadingEl.remove();
      this.renderPreview(contentEl, this.plan);
    } catch (error: any) {
      loadingEl.remove();
      const message = error?.message || 'Unknown error';
      contentEl.createDiv({ cls: 'qstorage-sync-error', text: `Analysis failed: ${message}` });
      new Notice(`Sync analysis failed: ${message}`);
      logger.error('Sync analysis failed:', error);
      this.plugin.recordSync('manual', `analysis failed: ${message}`);
      this.plugin.updateSyncStatus('error', 'Analysis failed');
      const buttons = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
      buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
    }
  }

  private renderPreview(containerEl: HTMLElement, plan: SyncPlan) {
    const totalChanges = plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;

    if (totalChanges === 0 && plan.conflicts.length === 0) {
      const text = plan.unreadable.length > 0
        ? `Nothing to sync, but ${plural(plan.unreadable.length, 'file')} could not be checked. They will be retried next sync.`
        : 'Everything is up to date';
      containerEl.createDiv({ cls: 'qstorage-sync-summary', text });
      if (plan.unreadable.length > 0) {
        this.renderSection(containerEl, 'Could not be checked', plan.unreadable.length, this.unreadableItems(plan), false, true);
      }
      const buttons = containerEl.createDiv({ cls: 'qstorage-sync-buttons' });
      buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
      return;
    }

    // MSYN-05
    const summary = [
      plan.uploads.length > 0 ? plural(plan.uploads.length, 'upload') : '',
      plan.downloads.length > 0 ? plural(plan.downloads.length, 'download') : '',
      plan.deletions.length > 0 ? `${plural(plan.deletions.length, 'remote deletion')}` : '',
      plan.localDeletions.length > 0 ? `${plan.localDeletions.length} moved to .trash` : '',
      plan.conflicts.length > 0 ? plural(plan.conflicts.length, 'conflict') : '',
    ].filter(Boolean).join(', ');
    containerEl.createDiv({ cls: 'qstorage-sync-summary', text: summary });

    const toItems = (list: SyncPlan['uploads']) => list.map(a => ({ path: a.path, reason: a.reason }));
    if (plan.uploads.length > 0) this.renderSection(containerEl, 'Uploads', plan.uploads.length, toItems(plan.uploads), false);
    if (plan.downloads.length > 0) this.renderSection(containerEl, 'Downloads', plan.downloads.length, toItems(plan.downloads), false);
    if (plan.conflicts.length > 0) this.renderSection(containerEl, 'Conflicts', plan.conflicts.length, toItems(plan.conflicts), false, true);
    if (plan.deletions.length > 0) this.renderSection(containerEl, 'Delete from QStorage', plan.deletions.length, toItems(plan.deletions), false, plan.massDeletion);
    if (plan.localDeletions.length > 0) this.renderSection(containerEl, 'Move to .trash on this device', plan.localDeletions.length, toItems(plan.localDeletions), false, plan.massDeletion);
    if (plan.unreadable.length > 0) this.renderSection(containerEl, 'Could not be checked', plan.unreadable.length, this.unreadableItems(plan), false, true);
    if (plan.excludedCount > 0) this.renderSection(containerEl, 'Excluded', plan.excludedCount, [], true);
    if (plan.unchanged.length > 0) this.renderSection(containerEl, 'Unchanged', plan.unchanged.length, toItems(plan.unchanged), true);

    const buttons = containerEl.createDiv({ cls: 'qstorage-sync-buttons' });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    const proceedButton = buttons.createEl('button', { text: 'Proceed' });
    proceedButton.addClass('mod-cta');
    proceedButton.addEventListener('click', () => this.executeSyncPlan());

    if (plan.massDeletion) {
      const deleteCount = plan.deletions.length + plan.localDeletions.length;
      const warning = containerEl.createDiv({ cls: 'qstorage-sync-mass-deletion' });
      warning.createEl('p', {
        text: `This sync would delete ${plural(deleteCount, 'file')} (QStorage has ${plan.remoteFileCount}, this vault has ${plan.localFileCount}). ` +
          'If you did not mean to delete them, cancel and check that the vault and bucket settings are right.',
      });
      const label = warning.createEl('label');
      const checkbox = label.createEl('input', { type: 'checkbox' });
      label.appendText(` Yes, delete these ${deleteCount} files`);
      proceedButton.disabled = true;
      checkbox.addEventListener('change', () => {
        proceedButton.disabled = !checkbox.checked;
      });
      containerEl.insertBefore(warning, buttons);
    }
  }

  private unreadableItems(plan: SyncPlan): Array<{ path: string; reason: string }> {
    return plan.unreadable.map(p => ({
      path: p,
      reason: plan.duplicateNames.includes(p)
        ? 'this name exists twice in different Unicode forms; rename one of them'
        : 'could not read file info; retried next sync',
    }));
  }

  private renderSection(
    containerEl: HTMLElement,
    title: string,
    count: number,
    files: Array<{ path: string; reason: string }>,
    collapsedByDefault: boolean,
    highlight = false
  ) {
    const details = containerEl.createEl('details', { cls: 'qstorage-sync-section' });
    if (!collapsedByDefault) details.setAttribute('open', '');
    if (highlight) details.addClass('qstorage-sync-section-conflict');
    details.createEl('summary', { text: `${title} (${count})` });

    if (files.length > 0) {
      const fileList = details.createDiv({ cls: 'qstorage-sync-file-list' });
      for (const file of files) {
        const item = fileList.createDiv({ cls: 'qstorage-sync-file-item' });
        item.createDiv({ cls: 'qstorage-sync-file-path', text: file.path });
        item.createDiv({ cls: 'qstorage-sync-file-reason', text: file.reason });
      }
    }
  }

  private async executeSyncPlan() {
    if (!this.plan || this.isExecuting) return;

    // CONF-R03: conflicts open the resolution modal first
    if (this.plan.conflicts.length > 0) {
      new ConflictResolutionModal(this.app, this.plan.conflicts, async (resolutions: ConflictResolution[]) => {
        await this.executeSyncWithResolutions(resolutions);
      }).open();
      return;
    }
    await this.executeSyncWithResolutions(null);
  }

  private async executeSyncWithResolutions(resolutions: ConflictResolution[] | null) {
    if (!this.plan || this.isExecuting) return;
    this.isExecuting = true;
    this.plugin.statusBar?.setStatus('syncing');

    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Syncing...' });
    const progress = contentEl.createDiv({ cls: 'qstorage-sync-progress' });
    const counterEl = progress.createDiv({ cls: 'qstorage-sync-progress-counter' });
    const fileEl = progress.createDiv({ cls: 'qstorage-sync-progress-file' });

    try {
      const { result, conflictResult } = await this.syncEngine.executePreviewed(
        this.plan,
        resolutions,
        (currentFile: string, done: number, total: number) => {
          counterEl.setText(`${done} / ${total}`);
          fileEl.setText(currentFile);
        }
      );

      const uploaded = result.uploaded + (conflictResult?.uploaded ?? 0);
      const downloaded = result.downloaded + (conflictResult?.downloaded ?? 0);
      let message = `Synced: ${uploaded} uploaded, ${downloaded} downloaded`;
      if (result.deleted > 0) message += `, ${result.deleted} deleted from QStorage`;
      if (result.trashedLocally > 0) message += `, ${result.trashedLocally} moved to .trash`;
      if (conflictResult && conflictResult.conflictCopies > 0) {
        const n = conflictResult.conflictCopies;
        message += `, ${n} conflict ${n !== 1 ? 'copies' : 'copy'}`;
      }

      const errors = [...result.errors, ...(conflictResult?.errors ?? [])];
      const skipped = [...result.skipped, ...(conflictResult?.skipped ?? [])];
      if (skipped.length > 0) message += ` (${skipped.length} skipped: changed during sync, run Sync again)`;
      if (errors.length > 0) message += ` (${plural(errors.length, 'error')})`;
      for (const e of errors) logger.error(`${e.path}: ${e.error}`);
      for (const s of skipped) logger.warn(`skipped ${s.path}: ${s.reason}`);

      if (result.unreadable.length > 0) message += ` (${plural(result.unreadable.length, 'file')} could not be checked)`;
      new Notice(message, 8000);
      logger.info(message);
      this.plugin.recordSync('manual', message);

      // Only a complete sync counts as "Synced" and may lift an auto-pause.
      if (errors.length > 0) {
        this.plugin.updateSyncStatus('error', `${plural(errors.length, 'file')} failed`);
      } else if (result.unreadable.length > 0) {
        this.plugin.updateSyncStatus('error', `${plural(result.unreadable.length, 'file')} could not be checked`);
      } else if (skipped.length > 0) {
        this.plugin.updateSyncStatus('error', `${plural(skipped.length, 'file')} skipped, sync again`);
      } else {
        this.plugin.updateSyncStatus('synced');
        await this.plugin.onManualSyncSucceeded();
      }

      // Mobile has no developer console: show what went wrong right here.
      if (errors.length > 0 || skipped.length > 0 || result.unreadable.length > 0) {
        this.renderProblems(message, errors, skipped, result.unreadable);
        return;
      }
    } catch (error: any) {
      new Notice(`Sync failed: ${error?.message || 'Unknown error'}`);
      logger.error('Sync failed:', error);
      this.plugin.recordSync('manual', `failed: ${error?.message || 'Unknown error'}`);
      this.plugin.updateSyncStatus('error', error?.message || 'Sync failed');
      this.renderProblems('Sync failed', [{ path: '(whole sync)', error: error?.message || 'Unknown error' }], [], []);
      return;
    }
    this.close();
  }

  private renderProblems(
    summary: string,
    errors: Array<{ path: string; error: string }>,
    skipped: Array<{ path: string; reason: string }>,
    unreadable: string[]
  ) {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Sync finished with problems' });
    contentEl.createDiv({ cls: 'qstorage-sync-summary', text: summary });
    if (errors.length > 0) {
      this.renderSection(contentEl, 'Failed', errors.length, errors.map(e => ({ path: e.path, reason: e.error })), false, true);
    }
    if (skipped.length > 0) {
      this.renderSection(contentEl, 'Skipped (sync again)', skipped.length, skipped.map(s => ({ path: s.path, reason: s.reason })), false);
    }
    if (unreadable.length > 0) {
      this.renderSection(contentEl, 'Could not be checked', unreadable.length, unreadable.map(p => ({ path: p, reason: 'could not read file info; retried next sync' })), false, true);
    }
    const buttons = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
    buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
  }

  onClose() {
    this.contentEl.empty();
  }
}
