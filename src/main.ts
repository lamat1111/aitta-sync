import { Plugin, Notice } from 'obsidian';
import { QStorageSyncSettings, DEFAULT_SETTINGS, QStorageSyncSettingTab } from './settings';
import { SyncEngine } from './sync-engine';
import { SyncPreviewModal } from './sync-preview-modal';

export default class QStorageSyncPlugin extends Plugin {
  settings!: QStorageSyncSettings;
  syncEngine: SyncEngine | null = null;

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new QStorageSyncSettingTab(this.app, this));

    // Initialize sync engine if credentials are configured
    if (this.settings.accessKeyId && this.settings.secretAccessKey && this.settings.bucketName) {
      this.syncEngine = new SyncEngine(this);
      await this.syncEngine.initialize();
    }

    // Add ribbon icon for sync (MSYN-01)
    this.addRibbonIcon('refresh-cw', 'QStorage Sync', () => {
      this.triggerSync();
    });

    // Add command for keyboard shortcut access
    this.addCommand({
      id: 'sync-now',
      name: 'Sync Now',
      callback: () => {
        this.triggerSync();
      },
    });
  }

  onunload() {
    // Clean up sync engine
    this.syncEngine?.destroy();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /**
   * Reinitialize sync engine (called when settings change)
   */
  async reinitializeSyncEngine(): Promise<void> {
    // Destroy existing engine
    this.syncEngine?.destroy();
    this.syncEngine = null;

    // Create new engine if credentials are configured
    if (this.settings.accessKeyId && this.settings.secretAccessKey && this.settings.bucketName) {
      this.syncEngine = new SyncEngine(this);
      await this.syncEngine.initialize();
    }
  }

  /**
   * Trigger sync flow - opens preview modal
   */
  triggerSync(): void {
    // Check if sync engine is initialized
    if (!this.syncEngine) {
      new Notice('Configure QStorage credentials first');
      return;
    }

    // Open sync preview modal
    new SyncPreviewModal(this.app, this.syncEngine, this).open();
  }
}
