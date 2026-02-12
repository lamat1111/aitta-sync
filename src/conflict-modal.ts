/**
 * Conflict Resolution Modal
 *
 * Shows conflicts detected during sync analysis and allows user to choose
 * how to resolve each conflict before sync proceeds.
 */

import { App, Modal } from 'obsidian';
import type { SyncAction } from './sync-types';
import type { ConflictResolution, ConflictResolutionChoice } from './sync-types';

export class ConflictResolutionModal extends Modal {
  private conflicts: SyncAction[];
  private onResolved: (resolutions: ConflictResolution[]) => void;
  private selections: Map<string, ConflictResolutionChoice> = new Map();

  constructor(
    app: App,
    conflicts: SyncAction[],
    onResolved: (resolutions: ConflictResolution[]) => void
  ) {
    super(app);
    this.conflicts = conflicts;
    this.onResolved = onResolved;

    // Initialize all selections with default "keep_newer"
    for (const conflict of conflicts) {
      this.selections.set(conflict.path, 'keep_newer');
    }
  }

  onOpen() {
    const { contentEl } = this;

    contentEl.empty();
    contentEl.addClass('qstorage-conflict-modal');

    // Title
    contentEl.createEl('h2', { text: 'Resolve Conflicts' });

    // Description
    const count = this.conflicts.length;
    contentEl.createDiv({
      cls: 'qstorage-conflict-description',
      text: `${count} file${count !== 1 ? 's' : ''} have been modified both locally and remotely. Choose how to resolve each conflict.`,
    });

    // Render each conflict
    for (const conflict of this.conflicts) {
      this.renderConflictCard(contentEl, conflict);
    }

    // Buttons
    const buttonContainer = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });

    const cancelButton = buttonContainer.createEl('button', { text: 'Cancel' });
    cancelButton.addEventListener('click', () => {
      this.close();
    });

    const resolveButton = buttonContainer.createEl('button', { text: 'Resolve All' });
    resolveButton.addClass('mod-cta');
    resolveButton.addEventListener('click', () => {
      this.handleResolveAll();
    });
  }

  private renderConflictCard(containerEl: HTMLElement, conflict: SyncAction) {
    const card = containerEl.createDiv({ cls: 'qstorage-conflict-card' });

    // File path
    card.createDiv({ cls: 'qstorage-conflict-path', text: conflict.path });

    // Date comparison
    const datesEl = card.createDiv({ cls: 'qstorage-conflict-dates' });

    const localMtime = conflict.localMtime || 0;
    const remoteMtime = conflict.remoteMtime || 0;

    const localDate = this.formatDate(localMtime);
    const remoteDate = this.formatDate(remoteMtime);

    // Determine which is newer
    const localIsNewer = localMtime > remoteMtime;

    const localLine = datesEl.createDiv();
    localLine.setText(`Local: ${localDate}`);
    if (localIsNewer) {
      localLine.addClass('qstorage-conflict-newer');
    }

    const remoteLine = datesEl.createDiv();
    remoteLine.setText(`Remote: ${remoteDate}`);
    if (!localIsNewer) {
      remoteLine.addClass('qstorage-conflict-newer');
    }

    // Resolution options (using select dropdown)
    const optionsEl = card.createDiv({ cls: 'qstorage-conflict-options' });

    const label = optionsEl.createEl('label');
    label.setText('Resolution: ');

    const select = label.createEl('select');
    select.addClass('dropdown');

    const options: Array<{ value: ConflictResolutionChoice; label: string }> = [
      { value: 'keep_newer', label: 'Keep Newer (auto-select)' },
      { value: 'keep_local', label: 'Keep Local (upload)' },
      { value: 'keep_remote', label: 'Keep Remote (download)' },
      { value: 'keep_both', label: 'Keep Both (create conflict copy)' },
    ];

    for (const option of options) {
      const optionEl = select.createEl('option', { text: option.label, value: option.value });
      if (option.value === 'keep_newer') {
        optionEl.setAttribute('selected', '');
      }
    }

    select.addEventListener('change', () => {
      const choice = select.value as ConflictResolutionChoice;
      this.selections.set(conflict.path, choice);
    });
  }

  private formatDate(timestamp: number): string {
    if (timestamp === 0) {
      return 'Unknown';
    }

    const date = new Date(timestamp);

    // Format as YYYY-MM-DD HH:MM:SS
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');

    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
  }

  private handleResolveAll() {
    // Collect all resolutions
    const resolutions: ConflictResolution[] = [];

    for (const conflict of this.conflicts) {
      const choice = this.selections.get(conflict.path) || 'keep_newer';

      resolutions.push({
        path: conflict.path,
        choice,
        localMtime: conflict.localMtime || 0,
        remoteMtime: conflict.remoteMtime || 0,
      });
    }

    // Call the callback
    this.onResolved(resolutions);

    // Close modal
    this.close();
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}
