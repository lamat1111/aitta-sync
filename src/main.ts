import { Plugin } from 'obsidian';
import { QStorageSyncSettings, DEFAULT_SETTINGS, QStorageSyncSettingTab } from './settings';

export default class QStorageSyncPlugin extends Plugin {
  settings!: QStorageSyncSettings;

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new QStorageSyncSettingTab(this.app, this));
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
