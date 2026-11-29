/**
 * Conflict Resolution Modal
 *
 * Shows conflicts detected during sync analysis and allows user to choose
 * how to resolve each conflict before sync proceeds.
 */

import { App, Modal, Setting } from 'obsidian';
import type { SyncAction } from './sync-types';
import type { ConflictResolution, ConflictResolutionChoice } from './sync-types';
import { hasNewerConflictVersion } from './sync-types';

// Keep both versions unless the user picks otherwise: no edit is lost by default.
const DEFAULT_CHOICE: ConflictResolutionChoice = 'keep_both';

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

    // Default to the choice that loses nothing
    for (const conflict of conflicts) {
      this.selections.set(conflict.path, DEFAULT_CHOICE);
    }
  }

  onOpen() {
    const { contentEl } = this;

    contentEl.empty();
    contentEl.addClass('qstorage-conflict-modal');

    // Title
    contentEl.createEl('h2', { text: 'Resolve conflicts' });
    const scroll = contentEl.createDiv({ cls: 'qstorage-sync-scroll' });

    // Description
    const count = this.conflicts.length;
    scroll.createDiv({
      cls: 'qstorage-conflict-description',
      text: `Choose which versions to keep for ${count} ${count === 1 ? 'file' : 'files'}. Keep both saves the QStorage version as a separate copy.`,
    });

    // Render each conflict
    for (const conflict of this.conflicts) {
      this.renderConflictCard(scroll, conflict);
    }

    // Buttons
    const buttonContainer = contentEl.createDiv({ cls: 'qstorage-sync-buttons' });

    const cancelButton = buttonContainer.createEl('button', { text: 'Cancel' });
    cancelButton.addEventListener('click', () => {
      this.close();
    });

    const resolveButton = buttonContainer.createEl('button', { text: 'Apply sync' });
    resolveButton.addClass('mod-cta');
    resolveButton.addEventListener('click', () => {
      this.handleResolveAll();
    });
  }

  private renderConflictCard(containerEl: HTMLElement, conflict: SyncAction) {
    const card = containerEl.createDiv({ cls: 'qstorage-conflict-card' });

    // File path
    card.createDiv({ cls: 'qstorage-conflict-path', text: conflict.path });
    card.createDiv({ cls: 'qstorage-conflict-description', text: conflict.reason });

    // Date comparison
    const datesEl = card.createDiv({ cls: 'qstorage-conflict-dates' });

    const localMtime = conflict.localMtime || 0;
    const remoteMtime = conflict.remoteMtime || 0;

    const localDate = this.formatDate(localMtime);
    const remoteDate = this.formatDate(remoteMtime);

    // Determine which is newer
    const localIsNewer = remoteMtime > 0 && localMtime > remoteMtime;

    const localLine = datesEl.createDiv();
    localLine.setText(`Local: ${localDate}`);
    if (localIsNewer) {
      localLine.addClass('qstorage-conflict-newer');
    }

    const remoteLine = datesEl.createDiv();
    remoteLine.setText(`Remote: ${remoteDate}`);
    if (localMtime > 0 && remoteMtime > localMtime) {
      remoteLine.addClass('qstorage-conflict-newer');
    }

    // Obsidian's own dropdown component, so it renders like every other setting.
    new Setting(card)
      .setName('Resolution')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({
            keep_both: 'Keep both (remote saved as a conflict copy)',
            ...(hasNewerConflictVersion(localMtime, remoteMtime) ? { keep_newer: 'Keep newer (discard the older version)' } : {}),
            keep_local: 'Keep this device\'s version',
            keep_remote: 'Keep the QStorage version',
          })
          .setValue(this.selections.get(conflict.path) ?? DEFAULT_CHOICE)
          .onChange((value) => {
            this.selections.set(conflict.path, value as ConflictResolutionChoice);
          })
      );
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
      const choice = this.selections.get(conflict.path) ?? DEFAULT_CHOICE;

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
