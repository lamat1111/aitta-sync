import { Modal, Notice, Setting, SuggestModal, type App } from 'obsidian';
import { classifyS3Error } from './error-handler';
import { logger } from './logger';
import { canonicalPath } from './path-names';
import type { TrashCopy } from './restore-trash';
import type { SyncEngine } from './sync-engine';

export async function openTrashRecovery(app: App, engine: SyncEngine, isCurrent: () => Promise<boolean>) {
  const loading = new Notice('Loading deleted files from QStorage…', 0);
  try {
    const copies = await engine.listTrashCopies();
    if (!await isCurrent()) {
      new Notice('The QStorage connection changed. Reopen Restore deleted file.');
    } else if (copies.length === 0) {
      new Notice('No deleted files are available in QStorage for this vault.');
    } else {
      new TrashPicker(app, copies, copy => void restore(copy)).open();
    }
  } catch (error) {
    reportRecoveryError('Could not list deleted files', error);
  } finally {
    loading.hide();
  }

  async function restore(copy: TrashCopy, destination?: string) {
    const restoring = new Notice('Restoring file from QStorage…', 0);
    try {
      if (!await isCurrent()) {
        new Notice('The QStorage connection changed. Reopen Restore deleted file.');
        return;
      }
      const result = await engine.restoreTrashCopy(copy, destination);
      switch (result.kind) {
        case 'missing':
          new Notice('This recovery copy is no longer available. It may have expired.');
          break;
        case 'changed':
          new Notice('This recovery copy changed. Reopen Restore deleted file to choose a copy.');
          break;
        case 'occupied':
          new RestoreAlternateModal(app, destination ?? copy.originalPath, result.alternative,
            () => void restore(copy, result.alternative)).open();
          break;
        case 'restored':
          new Notice(`Restored ${result.path}. Sync to send it to your other devices.`);
          break;
      }
    } catch (error) {
      reportRecoveryError(`Could not restore ${copy.originalPath}`, error);
    } finally {
      restoring.hide();
    }
  }
}

function reportRecoveryError(message: string, error: unknown): void {
  logger.warn(message, error);
  new Notice(`${message}. ${classifyS3Error(error).message}`);
}

class TrashPicker extends SuggestModal<TrashCopy> {
  private subtitles = new Map<string, string>();

  constructor(app: App, private copies: TrashCopy[], private select: (copy: TrashCopy) => void) {
    super(app);
    this.setPlaceholder('Search deleted files by vault path');
    const counts = new Map<string, number>();
    for (const copy of copies) {
      const path = canonicalPath(copy.originalPath);
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    const versions = new Map<string, number>();
    for (const copy of copies) {
      const path = canonicalPath(copy.originalPath);
      const date = copy.deletedAt?.toLocaleString() ?? 'Deletion time unknown';
      const version = (versions.get(path) ?? 0) + 1;
      versions.set(path, version);
      this.subtitles.set(copy.key, counts.get(path)! > 1 ? `${date} · Copy ${version}` : date);
    }
  }

  getSuggestions(query: string): TrashCopy[] {
    const term = canonicalPath(query.trim()).toLowerCase();
    return this.copies.filter(copy => canonicalPath(copy.originalPath).toLowerCase().includes(term));
  }

  renderSuggestion(copy: TrashCopy, el: HTMLElement): void {
    el.createDiv({ text: copy.originalPath, cls: 'suggestion-title' });
    el.createDiv({ text: this.subtitles.get(copy.key), cls: 'suggestion-note' });
  }

  onChooseSuggestion(copy: TrashCopy): void {
    this.select(copy);
  }
}

class RestoreAlternateModal extends Modal {
  constructor(app: App, private path: string, private alternative: string, private restore: () => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText('Restore under a different name?');
    this.contentEl.createEl('p', { text: `${this.path} is already in use.` });
    this.contentEl.createEl('p', { text: `Restore as ${this.alternative}?` });
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText('Cancel').onClick(() => this.close()))
      .addButton(button => button.setButtonText('Restore').setCta().onClick(() => {
        this.close();
        this.restore();
      }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
