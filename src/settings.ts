import { App, PluginSettingTab, Setting, Notice } from 'obsidian';
import type QStorageSyncPlugin from './main';

export interface QStorageSyncSettings {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  bucketPrefix: string;
}

export const DEFAULT_SETTINGS: QStorageSyncSettings = {
  accessKeyId: '',
  secretAccessKey: '',
  bucketName: '',
  bucketPrefix: '',
};

export class QStorageSyncSettingTab extends PluginSettingTab {
  plugin: QStorageSyncPlugin;

  constructor(app: App, plugin: QStorageSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;

    containerEl.empty();

    containerEl.createEl('h2', { text: 'QStorage Sync Settings' });

    // Getting Started section
    containerEl.createEl('h3', { text: 'Getting Started' });

    const descriptionEl = containerEl.createDiv({ cls: 'setting-item-description' });
    descriptionEl.createEl('p', {
      text: 'To use QStorage Sync, you need a QStorage account and bucket.',
    });

    const linksEl = descriptionEl.createDiv({ cls: 'qstorage-links' });
    linksEl.createEl('a', {
      text: 'Open QConsole to create your account and bucket',
      href: 'https://qconsole.quilibrium.com',
    });
    linksEl.createEl('br');
    linksEl.createEl('a', {
      text: 'QStorage Documentation',
      href: 'https://quilibrium.com/docs/qstorage',
    });

    containerEl.createDiv({ cls: 'setting-item-separator' });

    // QStorage Connection section
    containerEl.createEl('h3', { text: 'QStorage Connection' });

    // Read-only endpoint and region info
    const infoContainer = containerEl.createDiv({ cls: 'qstorage-info' });
    infoContainer.createDiv({ text: 'Endpoint: https://qstorage.quilibrium.com' });
    infoContainer.createDiv({ text: 'Region: q-world-1' });

    // Access Key ID
    new Setting(containerEl)
      .setName('Access Key ID')
      .setDesc('Your QStorage Access Key ID')
      .addText((text) =>
        text
          .setPlaceholder('Enter your Access Key ID')
          .setValue(this.plugin.settings.accessKeyId)
          .onChange(async (value) => {
            this.plugin.settings.accessKeyId = value;
            await this.plugin.saveSettings();
          })
      );

    // Secret Access Key
    new Setting(containerEl)
      .setName('Secret Access Key')
      .setDesc('Your QStorage Secret Access Key')
      .addText((text) => {
        text
          .setPlaceholder('Enter your Secret Access Key')
          .setValue(this.plugin.settings.secretAccessKey)
          .onChange(async (value) => {
            this.plugin.settings.secretAccessKey = value;
            await this.plugin.saveSettings();
          });
        // Mask the password field
        text.inputEl.type = 'password';
      });

    // Bucket Name
    new Setting(containerEl)
      .setName('Bucket Name')
      .setDesc('The QStorage bucket to sync with')
      .addText((text) =>
        text
          .setPlaceholder('my-vault-bucket')
          .setValue(this.plugin.settings.bucketName)
          .onChange(async (value) => {
            this.plugin.settings.bucketName = value;
            await this.plugin.saveSettings();
          })
      );

    // Bucket Prefix
    new Setting(containerEl)
      .setName('Bucket Prefix')
      .setDesc('Optional: organize multiple vaults in one bucket. Include trailing slash.')
      .addText((text) =>
        text
          .setPlaceholder('vault-name/')
          .setValue(this.plugin.settings.bucketPrefix)
          .onChange(async (value) => {
            this.plugin.settings.bucketPrefix = value;
            await this.plugin.saveSettings();
          })
      );

    // Test Connection button (placeholder for Task 3)
    new Setting(containerEl)
      .setName('Test Connection')
      .setDesc('Verify your QStorage credentials and bucket access')
      .addButton((button) =>
        button
          .setButtonText('Test Connection')
          .setCta()
          .onClick(async () => {
            // Placeholder - will be wired in Task 3
            new Notice('Test Connection functionality will be added in Task 3');
          })
      );
  }
}
