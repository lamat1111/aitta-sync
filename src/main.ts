import { Plugin } from 'obsidian';
import { QStorageSyncSettings, DEFAULT_SETTINGS, QStorageSyncSettingTab } from './settings';
import { SyncEngine } from './sync-engine';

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
}
