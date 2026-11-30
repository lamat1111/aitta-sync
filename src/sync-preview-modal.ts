/**
 * Sync Preview Modal
 *
 * Shows the sync plan with expandable file lists, executes it with progress
 * tracking, and reports a summary. A plan that deletes many files needs an
 * explicit confirmation before it can be applied.
 */

import { App, Modal, Notice, Platform } from 'obsidian';
import type AittaPlugin from './main';
import type { PreviewDeletionPolicy, PreviewProgress, SyncEngine } from './sync-engine';
import type { AnalysisProgress } from './sync-analyzer';
import type { SyncPlan, ConflictResolution } from './sync-types';
import { ConflictResolutionModal } from './conflict-modal';
import { logger } from './logger';
import { localTrashOption } from './local-deletion';
import { copyDiagnosticReport } from './diagnostic-ui';
import { isRecoverablePath, recoveryNotice, RESTORE_COMMAND } from './restore-trash';
import type { RemoteTrashRetention } from './settings';

const plural = (n: number, word: string) => `${n} ${word}${n !== 1 ? 's' : ''}`;

export interface SyncReport {
  summary: string;
  followUpPaths?: string[];
  needsAttention?: boolean;
  errors?: Array<{ path: string; error: string }>;
  skipped?: Array<{ path: string; reason: string }>;
  unreadable?: string[];
  unreadableReasons?: Record<string, string>;
  duplicateNames?: string[];
}

const UNREADABLE_NOTE = 'Aitta left these files exactly as they are on this device and in QStorage. Open the list to see why. Most clear up on the next sync.';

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
  const restore = `Recover with Aitta Sync: ${RESTORE_COMMAND}.`;
  if (unsupported === 0) return `QStorage keeps copies ${availability}. ${restore}`;
  const consoleHelp = `Use QConsole for ${plural(unsupported, 'path')} that the restore command cannot open.`;
  return `QStorage keeps copies ${availability}. ${unsupported < plan.deletions.length ? restore + ' ' : ''}${consoleHelp}`;
}

const countChanges = (plan: SyncPlan) =>
  plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;

const analysisMessages: Record<AnalysisProgress['stage'], string> = {
  recovery: 'Preparing to check for changes…',
  local: 'Scanning files on this device…',
  remote: 'Listing files in QStorage…',
  timestamps: 'Checking file timestamps in QStorage…',
  contents: 'Comparing file contents…',
  plan: 'Preparing the list of changes…',
  finish: 'Finishing the check…',
};

function createProgressDisplay(container: HTMLElement, message: string, label: string) {
  const stageEl = container.createDiv({ text: message, attr: { role: 'status' } });
  const progressEl = container.createEl('progress', {
    cls: 'aitta-sync-progress',
    attr: { 'aria-label': label },
  });
  const countEl = container.createDiv({ cls: 'aitta-loading-count' });

  const update = (stage: string, count?: { done: number; total: number; text: string }) => {
    if (stageEl.textContent !== stage) stageEl.setText(stage);
    if (count) {
      progressEl.max = count.total;
      progressEl.value = count.done;
      if (countEl.textContent !== count.text) countEl.setText(count.text);
    } else {
      progressEl.removeAttribute('value');
      progressEl.removeAttribute('max');
      countEl.empty();
    }
  };

  return {
    update,
    showAnalysis(progress: AnalysisProgress, stage = analysisMessages[progress.stage]) {
      update(stage, progress.stage === 'timestamps'
        ? { ...progress, text: `${progress.done} of ${progress.total} checks complete` }
        : undefined);
    },
  };
}

export class SyncPreviewModal extends Modal {
  private plan: SyncPlan | null = null;
  private isExecuting = false;
  private isOpen = false;
  private retryOnClose = false;
  private deletionPolicy!: PreviewDeletionPolicy;

  constructor(app: App, private syncEngine: SyncEngine, private plugin: AittaPlugin, private report?: SyncReport, private reviewPaths?: ReadonlySet<string>) {
    super(app);
  }

  async onOpen() {
    this.isOpen = true;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('aitta-preview');
    if (this.report) {
      this.renderResult(this.report);
      return;
    }
    this.plugin.setManualActivity('checking');
    contentEl.createEl('h2', { text: 'Sync preview' });
    const loadingEl = contentEl.createDiv({ cls: 'aitta-loading' });
    const display = createProgressDisplay(loadingEl, 'Waiting to check for changes…', 'Current check progress');

    try {
      const plan = await this.syncEngine.analyze(progress => {
        if (this.isOpen) display.showAnalysis(progress);
      }, this.reviewPaths);
      const empty = countChanges(plan) === 0 && plan.conflicts.length === 0;
      if (empty) await this.syncEngine.pruneRemoteTrash();
      if (!this.isOpen) return;
      if (this.syncEngine !== this.plugin.syncEngine) {
        this.renderResult({ summary: 'The connection changed. Review the current vault destination again.', needsAttention: true });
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
        const report = {
          summary, needsAttention: true, unreadable: plan.unreadable,
          unreadableReasons: plan.unreadableReasons, duplicateNames: plan.duplicateNames,
        };
        this.plugin.rememberManualResult(this.syncEngine, report);
        this.renderResult(report);
        return;
      }
      if (plan.unreadable.length === 0) {
        this.plugin.recordSync('manual', empty ? 'no changes' : 'changes found in preview');
        this.plugin.markSuccessfulCheck(empty ? true : 'preview', this.syncEngine, !empty, Boolean(this.reviewPaths));
        if (empty) this.plugin.rememberManualResult(this.syncEngine, { summary: this.reviewPaths ? 'The reviewed files are up to date.' : 'Everything is up to date.' });
      }
      this.renderPreview(contentEl, plan);
    } catch (error: any) {
      const message = error?.message || 'Unknown error';
      logger.error('Sync analysis failed:', error);
      if (!this.isOpen) return;
      const report = { summary: `Analysis failed: ${message}`, needsAttention: true };
      if (this.syncEngine === this.plugin.syncEngine) {
        this.plugin.recordSync('manual', `analysis failed: ${message}`);
        this.plugin.reportSyncProblem('Analysis failed');
        this.plugin.rememberManualResult(this.syncEngine, report);
      }
      this.renderResult(report);
    } finally {
      if (this.isOpen) this.plugin.setManualActivity();
    }
  }

  private renderPreview(contentEl: HTMLElement, plan: SyncPlan) {
    const containerEl = contentEl.createDiv({ cls: 'aitta-scroll' });
    const totalChanges = countChanges(plan);
    if (totalChanges === 0 && plan.conflicts.length === 0) {
      containerEl.createDiv({ cls: 'aitta-summary', text: this.reviewPaths ? 'The reviewed files are up to date.' : 'Everything is up to date' });
      const buttons = contentEl.createDiv({ cls: 'aitta-buttons' });
      buttons.createEl('button', { text: 'Close' }).addEventListener('click', () => this.close());
      return;
    }

    if (plan.deletions.length) {
      const removals = containerEl.createDiv({ cls: 'aitta-removals' });
      removals.createEl('h3', { text: `${plural(plan.deletions.length, 'file')} to remove from QStorage` });
      removals.createEl('p', { text: remoteRecovery(plan, this.deletionPolicy.remoteTrashRetention) });
    }

    // MSYN-05
    const summary = [
      plan.uploads.length > 0 ? plural(plan.uploads.length, 'upload') : '',
      plan.downloads.length > 0 ? plural(plan.downloads.length, 'download') : '',
      plan.conflicts.length > 0 ? plural(plan.conflicts.length, 'conflict') : '',
    ].filter(Boolean).join(', ');
    if (summary) containerEl.createDiv({ cls: 'aitta-summary', text: summary });
    containerEl.createEl('p', {
      text: plan.deletions.length || plan.localDeletions.length
        ? 'Aitta checks the vault again before applying removals.'
        : 'Aitta checks the reviewed files before applying changes. Files that changed again stay untouched.',
    });

    const buttons = contentEl.createDiv({ cls: 'aitta-buttons' });
    buttons.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());
    const proceedButton = buttons.createEl('button');
    proceedButton.addClass('mod-cta');
    let localRemoval: HTMLInputElement | undefined;
    let remoteRemoval: HTMLInputElement | undefined;
    const hasOtherChanges = totalChanges > plan.localDeletions.length || plan.conflicts.length > 0;
    const updateProceed = () => {
      const keepLocalCopies = plan.localDeletions.length > 0 && !localRemoval?.checked;
      const label = plan.conflicts.length ? 'Resolve conflicts'
        : keepLocalCopies ? (hasOtherChanges ? 'Sync other changes' : 'Keep local copies')
        : 'Apply sync';
      proceedButton.setText(label);
      proceedButton.disabled = Boolean(remoteRemoval && !remoteRemoval.checked);
    };
    proceedButton.addEventListener('click', () => {
      const keepLocalCopies = !localRemoval?.checked;
      if (keepLocalCopies && !hasOtherChanges) this.close();
      else void this.executeSyncPlan(keepLocalCopies);
    });

    if (plan.massDeletion && plan.deletions.length > 0) {
      const warning = containerEl.createDiv({ cls: 'aitta-mass-deletion' });
      const label = warning.createEl('label');
      remoteRemoval = label.createEl('input', { type: 'checkbox' });
      label.appendText(` Confirm removal of ${plural(plan.deletions.length, 'file')} from QStorage`);
      remoteRemoval.addEventListener('change', updateProceed);
    }
    if (plan.localDeletions.length > 0) {
      const warning = containerEl.createDiv({ cls: 'aitta-mass-deletion' });
      warning.createEl('h3', { text: `${plural(plan.localDeletions.length, 'file')} missing from QStorage` });
      warning.createEl('p', {
        text: 'These files are still on this device. Another device deleted them, or Aitta can’t tell a deletion from QStorage losing them (see each file below). Aitta will keep the local copies unless you choose to remove them.',
      });
      warning.createEl('p', { text: localRecovery(this.deletionPolicy.localTrashOption) });
      const label = warning.createEl('label');
      localRemoval = label.createEl('input', { type: 'checkbox' });
      const copies = plan.localDeletions.length === 1 ? 'the local copy' : `${plan.localDeletions.length} local copies`;
      label.appendText(` Remove ${copies} from this device`);
      localRemoval.addEventListener('change', updateProceed);
    }
    updateProceed();

    const toItems = (list: SyncPlan['uploads']) => list.map(a => ({ path: a.path, reason: a.reason }));
    if (plan.uploads.length > 0) this.renderSection(containerEl, 'Uploads', plan.uploads.length, toItems(plan.uploads), false);
    if (plan.downloads.length > 0) this.renderSection(containerEl, 'Downloads', plan.downloads.length, toItems(plan.downloads), false);
    if (plan.conflicts.length > 0) this.renderSection(containerEl, 'Conflicts', plan.conflicts.length, toItems(plan.conflicts), false, true);
    if (plan.deletions.length > 0) this.renderSection(containerEl, 'Delete from QStorage', plan.deletions.length, toItems(plan.deletions), false, plan.massDeletion);
    if (plan.localDeletions.length > 0) this.renderSection(containerEl, 'Missing from QStorage', plan.localDeletions.length, toItems(plan.localDeletions), false, true);
    if (plan.unreadable.length > 0) {
      this.renderSection(containerEl, 'Could not be checked', plan.unreadable.length,
        this.unreadableItems(plan.unreadable, plan.unreadableReasons, plan.duplicateNames), false, true, UNREADABLE_NOTE);
    }
    if (plan.excludedCount > 0) this.renderSection(containerEl, 'Excluded', plan.excludedCount, [], true);
    if (plan.unchanged.length > 0) this.renderSection(containerEl, 'Unchanged', plan.unchanged.length, toItems(plan.unchanged), true);
  }

  private unreadableItems(unreadable: string[], reasons: Record<string, string> = {}, duplicateNames: string[] = []): Array<{ path: string; reason: string }> {
    return unreadable.map(p => ({
      path: p,
      reason: reasons[p] ?? (duplicateNames.includes(p)
        ? 'this name exists twice in different Unicode forms; rename one of them'
        : 'could not read file info; tried again next sync'),
    }));
  }

  private renderSection(
    containerEl: HTMLElement,
    title: string,
    count: number,
    files: Array<{ path: string; reason: string }>,
    collapsedByDefault: boolean,
    highlight = false,
    note?: string,
  ) {
    const details = containerEl.createEl('details', { cls: 'aitta-section' });
    if (!collapsedByDefault && count <= 12) details.setAttribute('open', '');
    if (highlight) details.addClass('aitta-section-conflict');
    details.createEl('summary', { text: `${title} (${count})` });
    // Outside the collapsible part, so it reads even when the list is long and closed.
    if (note) containerEl.createEl('p', { cls: 'aitta-section-note', text: note });

    if (files.length === 0) return;
    const renderFiles = () => {
      if (!details.open) return;
      details.removeEventListener('toggle', renderFiles);
      const fileList = details.createDiv({ cls: 'aitta-file-list' });
      for (const file of files) {
        const item = fileList.createDiv({ cls: 'aitta-file-item' });
        item.createDiv({ cls: 'aitta-file-path', text: file.path });
        item.createDiv({ cls: 'aitta-file-reason', text: file.reason });
      }
    };
    if (details.open) renderFiles();
    else details.addEventListener('toggle', renderFiles);
  }

  private async executeSyncPlan(keepLocalCopies: boolean) {
    if (!this.plan || this.isExecuting) return;

    // CONF-R03: conflicts open the resolution modal first
    if (this.plan.conflicts.length > 0) {
      new ConflictResolutionModal(this.app, this.plan.conflicts, async (resolutions: ConflictResolution[]) => {
        await this.executeSyncWithResolutions(resolutions, keepLocalCopies);
      }).open();
      return;
    }
    await this.executeSyncWithResolutions(null, keepLocalCopies);
  }

  private async executeSyncWithResolutions(resolutions: ConflictResolution[] | null, keepLocalCopies: boolean) {
    if (!this.plan || !this.isOpen || this.isExecuting) return;
    const plan = this.plan;
    this.isExecuting = true;
    this.plugin.setManualActivity('syncing');

    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Sync approved' });
    const approved = [
      plan.uploads.length ? plural(plan.uploads.length, 'upload') : '',
      plan.downloads.length ? plural(plan.downloads.length, 'download') : '',
      plan.deletions.length ? plural(plan.deletions.length, 'QStorage removal') : '',
      !keepLocalCopies && plan.localDeletions.length ? plural(plan.localDeletions.length, 'local removal') : '',
      resolutions?.length ? plural(resolutions.length, 'conflict resolution') : '',
    ].filter(Boolean).join(', ');
    if (approved) contentEl.createDiv({ cls: 'aitta-summary', text: approved });
    if (plan.downloads.length) {
      contentEl.createDiv({ text: 'Visible vault files appear in the file explorer as Obsidian indexes them. The download count can also include hidden files.' });
    }
    if (Platform.isMobile) {
      contentEl.createDiv({ text: 'Keep Obsidian in the foreground. Closing the app stops sync. Reopen Obsidian and run Aitta Sync: Sync Now to check what is left.' });
    }
    const loadingEl = contentEl.createDiv({ cls: 'aitta-loading aitta-scroll' });
    const recheckMessage = plan.deletions.length || plan.localDeletions.length
      ? 'Checking the vault for changes made since your review…' : 'Checking the reviewed files…';
    const display = createProgressDisplay(loadingEl, recheckMessage, 'Sync progress');
    const fileEl = loadingEl.createDiv({ cls: 'aitta-progress-file' });
    const buttons = contentEl.createDiv({ cls: 'aitta-buttons' });
    const hideButton = buttons.createEl('button', { text: 'Hide and keep syncing' });
    hideButton.disabled = true;
    hideButton.addEventListener('click', () => this.close());

    const update = (stage: string, count?: { done: number; total: number; text: string }, path?: string) => {
      this.plugin.setManualProgress(stage, count?.text);
      if (!this.isOpen) return;
      display.update(stage, count);
      const file = path ? `Latest file: ${path}` : '';
      if (fileEl.textContent !== file) fileEl.setText(file);
    };
    update(recheckMessage);
    const showProgress = (progress: PreviewProgress) => {
      switch (progress.stage) {
        case 'recheck': {
          const check = progress.progress;
          update(recheckMessage, check.stage === 'timestamps'
            ? { ...check, text: `${check.done} of ${check.total} QStorage timestamp checks complete` }
            : undefined);
          break;
        }
        case 'apply':
          update('Applying file changes…', {
            ...progress, text: `${progress.done} of ${progress.total} processed · ${progress.downloaded} downloaded · ${progress.failed} failed`,
          }, progress.path);
          break;
        case 'verify':
          update('Verifying uploads in QStorage…');
          break;
        case 'retry':
          update(`Retrying ${plural(progress.count, 'upload')} in QStorage (attempt ${progress.attempt} of ${progress.maxAttempts})…`);
          break;
        case 'finish':
          update('Finishing sync…');
          break;
      }
    };

    try {
      await this.plugin.flushReinitialize();
      if (!this.isOpen) return;
      if (this.syncEngine !== this.plugin.syncEngine) {
        this.renderResult({ summary: 'Sync settings changed. Review the vault again to see the current changes.', needsAttention: true });
        return;
      }
      hideButton.disabled = false;
      const { result, conflictResult, keptLocally } = await this.syncEngine.executePreviewed(
        plan,
        resolutions,
        showProgress,
        this.deletionPolicy,
        keepLocalCopies,
      );
      if (!this.plugin.isCurrentSyncEngine(this.syncEngine)) {
        if (this.isOpen) this.close();
        return;
      }

      const uploaded = result.uploaded + (conflictResult?.uploaded ?? 0);
      const downloaded = result.downloaded + (conflictResult?.downloaded ?? 0);
      let message = `${uploaded} uploaded, ${downloaded} downloaded`;
      if (result.deleted > 0) message += `, ${result.deleted} deleted from QStorage`;
      if (result.trashedLocally > 0) message += `, ${result.trashedLocally} deleted on this device`;
      if (keptLocally > 0) message += `, ${plural(keptLocally, 'missing file')} kept on this device`;
      if (conflictResult && conflictResult.conflictCopies > 0) {
        const n = conflictResult.conflictCopies;
        message += `, ${n} conflict ${n !== 1 ? 'copies' : 'copy'}`;
      }

      const errors = [...result.errors, ...(conflictResult?.errors ?? [])];
      const skipped = [...result.skipped, ...(conflictResult?.skipped ?? [])];
      if (skipped.length > 0) message += `, ${skipped.length} skipped`;
      if (errors.length > 0) message += `, ${plural(errors.length, 'file')} failed`;
      for (const e of errors) logger.error(`${e.path}: ${e.error}`);
      for (const s of skipped) logger.warn(`skipped ${s.path}: ${s.reason}`);

      if (result.unreadable.length > 0) message += `, ${plural(result.unreadable.length, 'file')} could not be checked`;
      const needsAttention = Boolean(errors.length || skipped.length || result.unreadable.length);
      const report = {
        summary: message + recoveryNotice(result.retainedRemotely),
        followUpPaths: needsAttention && !this.reviewPaths && !keptLocally
          ? [...new Set([...errors.map(e => e.path), ...skipped.map(s => s.path), ...result.unreadable])]
          : undefined,
        needsAttention, errors, skipped, unreadable: result.unreadable,
        unreadableReasons: result.unreadableReasons, duplicateNames: result.duplicateNames,
      };
      new Notice(`${needsAttention ? 'Sync needs attention' : 'Sync complete'}\n${report.summary}`, 10000);
      logger.info(message);
      this.plugin.recordSync('manual', message);

      if (errors.length > 0) {
        this.plugin.reportSyncProblem(`${plural(errors.length, 'file')} failed`);
      } else if (result.unreadable.length > 0) {
        this.plugin.reportSyncProblem(`${plural(result.unreadable.length, 'file')} could not be checked`);
      } else if (skipped.length > 0) {
        this.plugin.reportSyncProblem(`${plural(skipped.length, 'file')} skipped, sync again`);
      } else {
        this.plugin.markSuccessfulCheck(true, this.syncEngine, keptLocally > 0, Boolean(this.reviewPaths));
      }

      this.plugin.rememberManualResult(this.syncEngine, report);
      if (this.isOpen) this.renderResult(report);
    } catch (error: any) {
      logger.error('Sync failed:', error);
      const report = { summary: `Sync failed: ${error?.message || 'Unknown error'}`, needsAttention: true };
      if (this.plugin.isCurrentSyncEngine(this.syncEngine)) {
        new Notice(report.summary);
        this.plugin.recordSync('manual', `failed: ${error?.message || 'Unknown error'}`);
        this.plugin.reportSyncProblem('Sync failed');
        this.plugin.rememberManualResult(this.syncEngine, report);
      }
      if (this.isOpen) this.renderResult(report);
      return;
    } finally {
      this.isExecuting = false;
      if (this.isOpen) this.plugin.setManualActivity();
      else this.plugin.previewClosed(this);
    }
  }

  private renderResult({
    summary, needsAttention, errors = [], skipped = [], unreadable = [], unreadableReasons, duplicateNames, followUpPaths,
  }: SyncReport) {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: needsAttention ? 'Sync needs attention' : 'Sync complete' });
    const problems = contentEl.createDiv({ cls: 'aitta-scroll' });
    problems.createDiv({ cls: 'aitta-summary', text: summary });
    if (this.plugin.getSyncStatus().review) {
      problems.createEl('p', { text: 'Auto-sync is still paused. Review sync again when you’re ready.' });
    }
    if (errors.length > 0) {
      this.renderSection(problems, 'Failed', errors.length, errors.map(e => ({ path: e.path, reason: e.error })), false, true);
    }
    if (skipped.length > 0) {
      this.renderSection(problems, 'Not applied yet', skipped.length, skipped.map(s => ({ path: s.path, reason: s.reason })), false);
    }
    if (unreadable.length > 0) {
      this.renderSection(problems, 'Could not be checked', unreadable.length,
        this.unreadableItems(unreadable, unreadableReasons, duplicateNames), false, true, UNREADABLE_NOTE);
    }
    const buttons = contentEl.createDiv({ cls: 'aitta-buttons' });
    buttons.createEl('button', { text: 'Close', cls: needsAttention ? undefined : 'mod-cta' })
      .addEventListener('click', () => this.close());
    if (!needsAttention) return;
    buttons.createEl('button', { text: 'Copy diagnostic report' })
      .addEventListener('click', () => void copyDiagnosticReport(this.app, this.plugin));
    buttons.createEl('button', { text: followUpPaths?.length ? `Review ${plural(followUpPaths.length, 'remaining file')}` : 'Review vault again', cls: 'mod-cta' }).addEventListener('click', () => {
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
