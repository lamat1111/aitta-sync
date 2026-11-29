/**
 * Sync Preview Modal
 *
 * Shows the sync plan with expandable file lists, executes it with progress
 * tracking, and reports a summary. A plan that deletes many files needs an
 * explicit confirmation before it can be applied.
 */

import { App, Modal, Notice, Platform } from 'obsidian';
import type QStorageSyncPlugin from './main';
import type { PreviewDeletionPolicy, SyncEngine } from './sync-engine';
import type { SyncPlan, ConflictResolution } from './sync-types';
import { ConflictResolutionModal } from './conflict-modal';
import { logger } from './logger';
import { localTrashOption } from './local-deletion';
import { copyDiagnosticReport } from './diagnostic-ui';
import { isRecoverablePath, recoveryNotice, RESTORE_COMMAND } from './restore-trash';
import type { RemoteTrashRetention } from './settings';

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

export function localDeletionHeading(app: App, option = localTrashOption(app)): string {
  switch (option) {
    case 'none': return 'Delete on this device';
    case 'local': return 'Move to .trash on this device';
    case 'system':
      if (Platform.isDesktopApp) return 'Move to system trash on this device';
  }
  return "Remove using Obsidian's Deleted files setting";
}

function localRecovery(option: unknown): string {
  switch (option) {
    case 'none': return 'This device keeps no trash copy.';
    case 'local': return 'Recover from .trash in this vault.';
    case 'system':
      if (Platform.isDesktopApp) return 'Recover from the system trash.';
  }
  return "Local recovery depends on Obsidian's Deleted files setting and what this device supports.";
}

function remoteRecovery(plan: SyncPlan, retention: RemoteTrashRetention): string {
  if (retention === 'none') return 'QStorage keeps no trash copy.';
  const availability = retention === 'forever' ? 'with no expiry' : 'for 30 days';
  const unsupported = plan.deletions.filter(action => !isRecoverablePath(action.remotePath ?? action.path)).length;
  const restore = `Recover with QStorage Sync: ${RESTORE_COMMAND}.`;
  if (unsupported === 0) return `QStorage keeps copies ${availability}. ${restore}`;
  const consoleHelp = `Use QConsole for ${plural(unsupported, 'path')} that the restore command cannot open.`;
  return `QStorage keeps copies ${availability}. ${unsupported < plan.deletions.length ? restore + ' ' : ''}${consoleHelp}`;
}

const countChanges = (plan: SyncPlan) =>
  plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;

export class SyncPreviewModal extends Modal {
  private plan: SyncPlan | null = null;
  private isExecuting = false;
  private isOpen = false;
  private retryOnClose = false;
  private deletionPolicy!: PreviewDeletionPolicy;

  constructor(app: App, private syncEngine: SyncEngine, private plugin: QStorageSyncPlugin) {
    super(app);
  }

  async onOpen() {
    this.isOpen = true;
    this.plugin.setManualActivity('checking');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('qstorage-sync-preview');
    contentEl.createEl('h2', { text: 'Sync preview' });
    const loadingEl = contentEl.createDiv({ cls: 'qstorage-sync-loading', text: 'Checking for changes…' });

    try {
      const plan = await this.syncEngine.analyze();
      const empty = countChanges(plan) === 0 && plan.conflicts.length === 0;
      if (empty) await this.syncEngine.pruneRemoteTrash();
      if (!this.isOpen) return;
      if (this.syncEngine !== this.plugin.syncEngine) {
        this.renderProblems('The connection changed. Retry to check the current vault destination.', [], [], []);
        return;
      }
      this.plan = plan;
      this.deletionPolicy = {
        remoteTrashRetention: this.plugin.settings.remoteTrashRetention ?? '30-days',
        localTrashOption: localTrashOption(this.app),
      };
      loadingEl.remove();
      if (empty && plan.unreadable.length > 0) {
        const summary = `${plural(plan.unreadable.length, 'file')} could not be checked`;
        this.plugin.recordSync('manual', summary);
        this.plugin.reportSyncProblem(summary);
        this.renderProblems(summary, [], [], plan.unreadable);
        return;
      }
      if (plan.unreadable.length === 0) {
        this.plugin.recordSync('manual', empty ? 'no changes' : 'changes found in preview');
        this.plugin.markSuccessfulCheck(true, this.syncEngine, !empty);
      }
      this.renderPreview(contentEl, plan);
    } catch (error: any) {
      const message = error?.message || 'Unknown error';
      logger.error('Sync analysis failed:', error);
      if (!this.isOpen) return;
      if (this.syncEngine === this.plugin.syncEngine) {
        this.plugin.recordSync('manual', `analysis failed: ${message}`);
        this.plugin.reportSyncProblem('Analysis failed');
      }
      this.renderProblems(`Analysis failed: ${message}`, [], [], []);
    } finally {
      if (this.isOpen) this.plugin.setManualActivity();
    }
  }

  private renderPreview(contentEl: HTMLElement, plan: SyncPlan) {
    const containerEl = contentEl.createDiv({ cls: 'qstorage-sync-scroll' });
    const totalChanges = countChanges(plan);
    if (totalChanges === 0 && plan.conflicts.length === 0) {
      containerEl.createDiv({ cls: 'qstorage-sync-summary', text: 'Everything is up to date' });
      const buttons = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
      buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
      return;
    }

    if (plan.deletions.length || plan.localDeletions.length) {
      const removals = containerEl.createDiv({ cls: 'qstorage-sync-removals' });
      removals.createEl('h3', { text: 'Planned removals' });
      removals.createEl('strong', { text: `${plural(plan.deletions.length, 'file')} from QStorage` });
      if (plan.deletions.length) removals.createEl('p', { text: remoteRecovery(plan, this.deletionPolicy.remoteTrashRetention) });
      removals.createEl('strong', { text: `${plural(plan.localDeletions.length, 'file')} from this device` });
      if (plan.localDeletions.length) removals.createEl('p', { text: localRecovery(this.deletionPolicy.localTrashOption) });
    }

    // MSYN-05
    const summary = [
      plan.uploads.length > 0 ? plural(plan.uploads.length, 'upload') : '',
      plan.downloads.length > 0 ? plural(plan.downloads.length, 'download') : '',
      plan.conflicts.length > 0 ? plural(plan.conflicts.length, 'conflict') : '',
    ].filter(Boolean).join(', ');
    if (summary) containerEl.createDiv({ cls: 'qstorage-sync-summary', text: summary });

    const buttons = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    const proceedButton = buttons.createEl('button', { text: plan.conflicts.length > 0 ? 'Resolve conflicts' : 'Apply sync' });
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
    }

    const toItems = (list: SyncPlan['uploads']) => list.map(a => ({ path: a.path, reason: a.reason }));
    if (plan.uploads.length > 0) this.renderSection(containerEl, 'Uploads', plan.uploads.length, toItems(plan.uploads), false);
    if (plan.downloads.length > 0) this.renderSection(containerEl, 'Downloads', plan.downloads.length, toItems(plan.downloads), false);
    if (plan.conflicts.length > 0) this.renderSection(containerEl, 'Conflicts', plan.conflicts.length, toItems(plan.conflicts), false, true);
    if (plan.deletions.length > 0) this.renderSection(containerEl, 'Delete from QStorage', plan.deletions.length, toItems(plan.deletions), false, plan.massDeletion);
    if (plan.localDeletions.length > 0) this.renderSection(containerEl, localDeletionHeading(this.app, this.deletionPolicy.localTrashOption), plan.localDeletions.length, toItems(plan.localDeletions), false, plan.massDeletion);
    if (plan.unreadable.length > 0) this.renderSection(containerEl, 'Could not be checked', plan.unreadable.length, this.unreadableItems(plan.unreadable), false, true);
    if (plan.excludedCount > 0) this.renderSection(containerEl, 'Excluded', plan.excludedCount, [], true);
    if (plan.unchanged.length > 0) this.renderSection(containerEl, 'Unchanged', plan.unchanged.length, toItems(plan.unchanged), true);
  }

  private unreadableItems(unreadable: string[], duplicateNames: string[] = this.plan?.duplicateNames ?? []): Array<{ path: string; reason: string }> {
    return unreadable.map(p => ({
      path: p,
      reason: duplicateNames.includes(p)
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
    if (!collapsedByDefault && count <= 12) details.setAttribute('open', '');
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
    if (!this.plan || !this.isOpen || this.isExecuting) return;
    this.isExecuting = true;
    this.plugin.setManualActivity('syncing');

    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Syncing...' });
    const progress = contentEl.createDiv({ cls: 'qstorage-sync-progress' });
    const counterEl = progress.createDiv({ cls: 'qstorage-sync-progress-counter' });
    const fileEl = progress.createDiv({ cls: 'qstorage-sync-progress-file' });

    try {
      await this.plugin.flushReinitialize();
      if (!this.isOpen) return;
      if (this.syncEngine !== this.plugin.syncEngine) {
        this.renderProblems('Sync settings changed. Retry to review a fresh plan.', [], [], []);
        return;
      }
      const { result, conflictResult } = await this.syncEngine.executePreviewed(
        this.plan,
        resolutions,
        (currentFile: string, done: number, total: number) => {
          counterEl.setText(`${done} / ${total}`);
          fileEl.setText(currentFile);
        },
        this.deletionPolicy
      );

      const uploaded = result.uploaded + (conflictResult?.uploaded ?? 0);
      const downloaded = result.downloaded + (conflictResult?.downloaded ?? 0);
      let message = `Synced: ${uploaded} uploaded, ${downloaded} downloaded`;
      if (result.deleted > 0) message += `, ${result.deleted} deleted from QStorage`;
      if (result.trashedLocally > 0) message += `, ${result.trashedLocally} deleted on this device`;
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
      new Notice(message + recoveryNotice(result.retainedRemotely), 10000);
      logger.info(message);
      this.plugin.recordSync('manual', message);

      // Only a complete run against the current destination may lift an auto-pause.
      if (this.syncEngine !== this.plugin.syncEngine) {
        this.close();
        return;
      }
      if (errors.length > 0) {
        this.plugin.reportSyncProblem(`${plural(errors.length, 'file')} failed`);
      } else if (result.unreadable.length > 0) {
        this.plugin.reportSyncProblem(`${plural(result.unreadable.length, 'file')} could not be checked`);
      } else if (skipped.length > 0) {
        this.plugin.reportSyncProblem(`${plural(skipped.length, 'file')} skipped, sync again`);
      } else {
        this.plugin.markSuccessfulCheck(true);
      }

      // Mobile has no developer console: show what went wrong right here.
      if (errors.length > 0 || skipped.length > 0 || result.unreadable.length > 0) {
        if (this.isOpen) this.renderProblems(message, errors, skipped, result.unreadable, result.duplicateNames);
        return;
      }
    } catch (error: any) {
      new Notice(`Sync failed: ${error?.message || 'Unknown error'}`);
      logger.error('Sync failed:', error);
      if (this.syncEngine === this.plugin.syncEngine) {
        this.plugin.recordSync('manual', `failed: ${error?.message || 'Unknown error'}`);
        this.plugin.reportSyncProblem('Sync failed');
      }
      if (this.isOpen) this.renderProblems(`Sync failed: ${error?.message || 'Unknown error'}`, [], [], []);
      return;
    } finally {
      this.isExecuting = false;
      if (this.isOpen) this.plugin.setManualActivity();
      else this.plugin.previewClosed(this);
    }
    if (this.isOpen) this.close();
  }

  private renderProblems(
    summary: string,
    errors: Array<{ path: string; error: string }>,
    skipped: Array<{ path: string; reason: string }>,
    unreadable: string[],
    duplicateNames?: string[],
  ) {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Sync needs attention' });
    const problems = contentEl.createDiv({ cls: 'qstorage-sync-scroll' });
    problems.createDiv({ cls: 'qstorage-sync-summary', text: summary });
    if (errors.length > 0) {
      this.renderSection(problems, 'Failed', errors.length, errors.map(e => ({ path: e.path, reason: e.error })), false, true);
    }
    if (skipped.length > 0) {
      this.renderSection(problems, 'Skipped (sync again)', skipped.length, skipped.map(s => ({ path: s.path, reason: s.reason })), false);
    }
    if (unreadable.length > 0) {
      this.renderSection(problems, 'Could not be checked', unreadable.length, this.unreadableItems(unreadable, duplicateNames), false, true);
    }
    const buttons = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });
    buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
    buttons.createEl('button', { text: 'Copy diagnostic report' })
      .addEventListener('click', () => void copyDiagnosticReport(this.app, this.plugin));
    buttons.createEl('button', { text: 'Retry', cls: 'mod-cta' }).addEventListener('click', () => {
      if (this.retryOnClose) return;
      this.retryOnClose = true;
      this.close();
    });
  }

  onClose() {
    this.isOpen = false;
    this.contentEl.empty();
    const retry = this.retryOnClose;
    this.retryOnClose = false;
    if (!this.isExecuting) this.plugin.previewClosed(this, retry);
  }
}
