import { Plugin } from 'obsidian';

// Settings interface and defaults will be imported from settings.ts
// Using type assertion for now to allow build to pass before Task 2
interface QStorageSyncSettings {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  bucketPrefix: string;
}

const DEFAULT_SETTINGS: QStorageSyncSettings = {
  accessKeyId: '',
  secretAccessKey: '',
  bucketName: '',
  bucketPrefix: '',
};

export default class QStorageSyncPlugin extends Plugin {
  settings!: QStorageSyncSettings;

  async onload() {
    await this.loadSettings();

    // Settings tab will be added in Task 2
    // this.addSettingTab(new QStorageSyncSettingTab(this.app, this));
  }

  onunload() {
    // Cleanup will be added as needed
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}
