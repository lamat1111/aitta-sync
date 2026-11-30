import { App, PluginSettingTab, Setting, Notice, type ButtonComponent } from 'obsidian';
import type AittaPlugin from './main';
import { normalizeBucketPrefix, testConnection } from './qstorage-client';
import { ExclusionEngine } from './exclusion';
import { logger } from './logger';
import { copyDiagnosticReport } from './diagnostic-ui';
import { renderWordmark } from './wordmark';

import type { SyncStatusHistory } from './sync-status';

export type RemoteTrashRetention = '30-days' | 'forever' | 'none';

export interface AittaSettings {
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  bucketPrefix: string;
  excludePatterns: string;  // One pattern per line
  syncCommunityPlugins: boolean;
  syncObsidianConfig: boolean;
  extraHiddenFolders: string;  // One hidden folder per line, synced besides the config folder
  previousBucketPrefix: string;  // Tracks old prefix for migration
  autoSyncEnabled: boolean;
  autoSyncPaused: boolean;
  syncStatusHistory?: SyncStatusHistory[];
  remoteTrashRetention: RemoteTrashRetention;
  pullIntervalMinutes: number;  // 0 = only sync on local changes
}

export const DEFAULT_SETTINGS: AittaSettings = {
  accessKeyId: '',
  secretAccessKey: '',
  bucketName: '',
  bucketPrefix: '',
  excludePatterns: '',
  syncCommunityPlugins: true,
  syncObsidianConfig: true,
  extraHiddenFolders: '',
  previousBucketPrefix: '',
  autoSyncEnabled: false,
  autoSyncPaused: false,
  remoteTrashRetention: '30-days',
  pullIntervalMinutes: 5,
};

export class AittaSettingTab extends PluginSettingTab {
  plugin: AittaPlugin;
  private statusRow?: Setting;
  private syncButton?: ButtonComponent;
  private resultButton?: ButtonComponent;
  private pauseRow?: Setting;
  private pauseButton?: ButtonComponent;
  private credentialDraft?: Pick<AittaSettings, 'accessKeyId' | 'secretAccessKey'>;
  private hiddenFoldersEdited = false;

  constructor(app: App, plugin: AittaPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.credentialDraft = undefined;
    this.statusRow = this.pauseRow = undefined;
    this.syncButton = this.resultButton = this.pauseButton = undefined;
    // Apply connection changes the user typed but did not leave the field for.
    if (this.hiddenFoldersEdited) this.applyHiddenFolders();
    else void this.plugin.flushReinitialize();
  }

  private applyHiddenFolders(): void {
    if (!this.hiddenFoldersEdited) return;
    this.hiddenFoldersEdited = false;
    this.plugin.scheduleReinitialize();
    void this.plugin.flushReinitialize().then(() => this.refreshIfIdle());
  }

  refreshSyncStatus(): void {
    const status = this.plugin.getSyncStatus();
    if (this.statusRow && this.syncButton) {
      const { descEl } = this.statusRow;
      descEl.empty();
      descEl.createDiv({ cls: 'qstorage-status-label', text: status.label });
      if (status.manualProgress) {
        descEl.createDiv({ text: status.manualProgress.stage });
        if (status.manualProgress.count) descEl.createDiv({ text: status.manualProgress.count });
      } else if (status.progress && status.progress.total > 0) {
        const { done, total } = status.progress;
        const progress = descEl.createEl('progress', { cls: 'aitta-sync-progress', attr: { 'aria-label': 'Sync progress' } });
        progress.max = total;
        progress.value = done;
        descEl.createDiv({ text: `${done} of ${total} files processed` });
      } else if (status.autoSyncRunning) {
        descEl.createEl('progress', { cls: 'aitta-sync-progress', attr: { 'aria-label': 'Sync progress' } });
      }
      if (!status.busy && status.error) descEl.createDiv({ text: status.error });
      if (status.pauseDetail) descEl.createDiv({ text: status.pauseDetail });
      if (!status.busy && status.manualResult) {
        descEl.createDiv({ text: `Last manual sync: ${status.manualResult.summary}` });
      }
      if (!status.busy && status.lastAutoOutcome) {
        descEl.createDiv({ text: `Last auto-sync: ${status.lastAutoOutcome}` });
      }
      descEl.createDiv({
        text: status.lastCheckedAt
          ? `Last successful check: ${new Date(status.lastCheckedAt).toLocaleString()}`
          : 'No successful check yet',
      });
      if (this.plugin.isConfigured()) {
        const { bucketName, bucketPrefix } = this.plugin.settings;
        descEl.createDiv({ text: `Bucket: ${bucketName.trim()}` });
        descEl.createDiv({ text: `Prefix: ${normalizeBucketPrefix(bucketPrefix) || '(bucket root)'}` });
        descEl.createDiv({ text: 'Use the same bucket and prefix on every device that syncs this vault.' });
      }
      this.syncButton.buttonEl.hidden = !this.plugin.isConfigured();
      this.syncButton.setButtonText(status.review ? 'Review sync' : 'Sync Now').setDisabled(status.busy);
      if (this.resultButton) this.resultButton.buttonEl.hidden = status.busy || !status.manualResult;
    }

    if (this.pauseRow && this.pauseButton) {
      this.pauseRow.settingEl.hidden = status.review;
      const paused = this.plugin.settings.autoSyncPaused;
      this.pauseRow.setName(paused ? 'Resume Auto-Sync' : 'Pause Auto-Sync');
      this.pauseButton.setButtonText(paused ? 'Resume' : 'Pause').setDisabled(paused && status.autoSyncRunning);
    }
  }

  /** Re-render once the engine is rebuilt, unless the user is typing in a field. */
  private refreshIfIdle(): void {
    if (this.containerEl.contains(this.containerEl.ownerDocument.activeElement)) return;
    this.display();
  }

  /**
   * Connection fields: save on every keystroke, rebuild the engine after a
   * short pause, and apply immediately when the field loses focus.
   */
  private bindConnectionField(inputEl: HTMLInputElement | HTMLTextAreaElement): void {
    inputEl.addEventListener('change', () => {
      void this.plugin.flushReinitialize().then(() => this.refreshIfIdle());
    });
  }

  display(): void {
    const { containerEl } = this;

    containerEl.empty();
    renderWordmark(containerEl);
    this.statusRow = new Setting(containerEl).setName('Sync status').setClass('aitta-status')
      .addButton(button => {
        this.resultButton = button.setButtonText('View last result').onClick(() => this.plugin.showManualResult());
      })
      .addButton(button => {
        this.syncButton = button.setCta().onClick(() => this.plugin.triggerSync());
      });
    this.statusRow.descEl.setAttribute('aria-live', 'polite');
    this.pauseRow = this.pauseButton = undefined;

    // Built only from Setting components so spacing follows Obsidian's own layout.
    new Setting(containerEl)
      .setName('Getting started')
      .setDesc(createFragment((frag) => {
        frag.appendText('You need a QStorage account and a bucket. ');
        frag.createEl('a', { text: 'Open QConsole', href: 'https://qconsole.quilibrium.com' });
        frag.appendText(' to create them, or read the ');
        frag.createEl('a', { text: 'QStorage documentation', href: 'https://docs.quilibrium.com/docs/category/qstorage/' });
        frag.appendText('.');
      }));

    new Setting(containerEl)
      .setName('QStorage connection')
      .setDesc('Endpoint https://qstorage.quilibrium.com, region q-world-1')
      .setHeading();

    const draft = this.credentialDraft ??= {
      accessKeyId: this.plugin.settings.accessKeyId,
      secretAccessKey: this.plugin.settings.secretAccessKey,
    };

    new Setting(containerEl)
      .setName('Access Key ID')
      .setDesc('Your QStorage Access Key ID')
      .addText((text) =>
        text
          .setPlaceholder('Enter your Access Key ID')
          .setValue(draft.accessKeyId)
          .onChange(value => { draft.accessKeyId = value; })
      );

    // Secret Access Key
    new Setting(containerEl)
      .setName('Secret Access Key')
      .setDesc('Your QStorage Secret Access Key')
      .addText((text) => {
        text
          .setPlaceholder('Enter your Secret Access Key')
          .setValue(draft.secretAccessKey)
          .onChange(value => { draft.secretAccessKey = value; });
        // Mask the password field
        text.inputEl.type = 'password';
      });

    const saveKeysRow = new Setting(containerEl)
      .setDesc(this.plugin.credentialStorageMessage)
      .addButton(button => button.setButtonText('Save keys').onClick(async () => {
        try {
          this.plugin.saveCredentials(draft.accessKeyId, draft.secretAccessKey);
        } catch {
          new Notice('Aitta could not save the QStorage keys. Try again.');
          return;
        }
        saveKeysRow.setDesc(this.plugin.credentialStorageMessage);
        this.plugin.scheduleReinitialize();
        await this.plugin.flushReinitialize();
        new Notice('Aitta is using the keys you entered. Obsidian manages saving them to this device.');
      }));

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
            this.plugin.scheduleReinitialize(() => this.refreshIfIdle());
            await this.plugin.saveSettings();
          })
          .then((t) => this.bindConnectionField(t.inputEl))
      );

    // Bucket Prefix
    new Setting(containerEl)
      .setName('Bucket Prefix')
      .setDesc('Optional: keep several vaults in one bucket, e.g. "my-vault". A trailing slash is added automatically.')
      .addText((text) =>
        text
          .setPlaceholder('vault-name/')
          .setValue(this.plugin.settings.bucketPrefix)
          .onChange(async (value) => {
            // The plugin records the prefix the engine was using as previousBucketPrefix
            // when it rebuilds the engine, so half-typed values never become the migration source.
            this.plugin.settings.bucketPrefix = value;
            this.plugin.scheduleReinitialize(() => this.refreshIfIdle());
            await this.plugin.saveSettings();
          })
          .then((t) => this.bindConnectionField(t.inputEl))
      );

    // Test Connection button with result display
    const testConnectionSetting = new Setting(containerEl)
      .setName('Test Connection')
      .setDesc('Verify your QStorage credentials and bucket access');

    const defaultTestDesc = 'Verify your QStorage credentials and bucket access';
    const showTestResult = (text: string, ok: boolean) => {
      // Shown in place of the description, right under the button.
      testConnectionSetting.descEl.empty();
      testConnectionSetting.descEl.createSpan({
        text,
        cls: ok ? 'qstorage-test-success-text' : 'qstorage-test-error-text',
      });
    };

    testConnectionSetting.addButton((button) =>
      button
        .setButtonText('Test Connection')
        .onClick(async () => {
          // Validate required fields
          if (draft.accessKeyId !== this.plugin.settings.accessKeyId ||
              draft.secretAccessKey !== this.plugin.settings.secretAccessKey) {
            new Notice('Choose Save keys before testing the connection.');
            return;
          }
          if (!this.plugin.settings.accessKeyId || !this.plugin.settings.secretAccessKey || !this.plugin.settings.bucketName) {
            new Notice('Please fill in Access Key ID, Secret Access Key, and Bucket Name');
            return;
          }

          // Disable button and update text
          button.setDisabled(true);
          button.setButtonText('Testing...');

          testConnectionSetting.setDesc(defaultTestDesc);

          try {
            const result = await testConnection({
              accessKeyId: this.plugin.settings.accessKeyId,
              secretAccessKey: this.plugin.settings.secretAccessKey,
              bucketName: this.plugin.settings.bucketName,
              bucketPrefix: this.plugin.settings.bucketPrefix,
            });

            // Show result via Notice
            new Notice(result.message);

            showTestResult(result.message, result.success);
          } catch (error: any) {
            const errorMsg = `Unexpected error: ${error.message || 'Unknown error'}`;
            new Notice(errorMsg);

            showTestResult(errorMsg, false);
          } finally {
            // Re-enable button
            button.setDisabled(false);
            button.setButtonText('Test Connection');
          }
        })
    );

    new Setting(containerEl).setName('Sync settings').setHeading();

    const configSyncSettings = [
      {
        key: 'syncCommunityPlugins',
        name: 'Sync community plugins',
        description: 'Sync plugin files, plugin settings, and the enabled-plugin list on this device.',
      },
      {
        key: 'syncObsidianConfig',
        name: 'Sync other Obsidian configuration',
        description: 'Sync other files in this device’s Obsidian configuration folder.',
      },
    ] as const;
    for (const { key, name, description } of configSyncSettings) {
      new Setting(containerEl)
        .setName(name)
        .setDesc(description + ' Turning this off leaves existing copies in place. When you turn it back on, differing copies are compared as a first sync.')
        .addToggle(toggle => toggle
          .setValue(this.plugin.settings[key])
          .onChange(async value => {
            this.plugin.settings[key] = value;
            this.plugin.scheduleReinitialize();
            await this.plugin.saveSettings();
          }));
    }

    new Setting(containerEl)
      .setName('Keep deleted notes in QStorage')
      .setDesc('Use Aitta Sync: Restore deleted file in the command palette to recover retained copies. Obsidian’s Deleted files setting controls where local deleted files go.')
      .addDropdown(dropdown => dropdown
        .addOption('30-days', '30 days')
        .addOption('forever', 'Forever')
        .addOption('none', 'Don’t keep')
        .setValue(this.plugin.settings.remoteTrashRetention)
        .onChange(async value => {
          this.plugin.settings.remoteTrashRetention = value as RemoteTrashRetention;
          await this.plugin.saveSettings();
        }));


    new Setting(containerEl)
      .setName('Exclude Patterns')
      .setDesc(createFragment((frag) => {
        frag.appendText('Files matching these patterns are never synced. One pattern per line, glob syntax (*.tmp, videos/**).');
        frag.createEl('br');
        frag.appendText('Always excluded: ' + ExclusionEngine.getDefaultPatterns().join(', '));
      }))
      .addTextArea((text) => {
        text
          .setPlaceholder('*.tmp\n.DS_Store\nvideos/**')
          .setValue(this.plugin.settings.excludePatterns)
          .onChange(async (value) => {
            this.plugin.settings.excludePatterns = value;
            this.plugin.scheduleReinitialize();
            await this.plugin.saveSettings();
          });
        this.bindConnectionField(text.inputEl);

        // Set text area size
        text.inputEl.rows = 5;
        text.inputEl.cols = 50;

        // Validate patterns on blur (EXCL-06)
        text.inputEl.addEventListener('blur', () => {
          const currentValue = text.getValue();
          const patterns = currentValue.split('\n').filter((p: string) => p.trim() !== '');
          const exclusionEngine = new ExclusionEngine({ userPatterns: [] });

          for (const pattern of patterns) {
            const validation = exclusionEngine.validatePattern(pattern);
            if (!validation.valid) {
              new Notice(`Invalid pattern "${pattern}": ${validation.error}`);
              return;
            }
          }
        });
      });

    new Setting(containerEl)
      .setName('Also sync these hidden folders')
      .setDesc(createFragment(frag => {
        frag.appendText('Obsidian ignores files and folders whose name starts with a dot, so Aitta skips them too, except the Obsidian configuration folder. Most are caches that each device rebuilds (.smart-env) or tools for one computer (.git, .vscode).');
        frag.createEl('br');
        frag.appendText('List a hidden folder here, one per line, only if a plugin keeps data in it that you need on every device. Applies to this device only.');
      }))
      .addTextArea(text => {
        text
          .setPlaceholder('.my-plugin-data')
          .setValue(this.plugin.settings.extraHiddenFolders)
          .onChange(async value => {
            // Rebuilt only when the user leaves the field: a rebuild pauses the
            // history of every folder missing from the list, and a half-typed
            // name would pause the real one.
            this.plugin.settings.extraHiddenFolders = value;
            this.hiddenFoldersEdited = true;
            await this.plugin.saveSettings();
          });
        text.inputEl.addEventListener('change', () => this.applyHiddenFolders());
        text.inputEl.rows = 3;
        text.inputEl.cols = 50;
      });

    // Auto-Sync section (only show if credentials configured)
    if (this.plugin.isConfigured()) {
      new Setting(containerEl).setName('Auto-sync').setHeading();

      // Auto-Sync toggle
      new Setting(containerEl)
        .setName('Enable Auto-Sync')
        .setDesc('Sync automatically when Obsidian starts, when files change, and at a regular interval. Pauses instead of syncing when there are conflicts or many deletions. Disabled by default.')
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.autoSyncEnabled)
            .onChange(async (value) => {
              await this.plugin.setAutoSyncEnabled(value);
              // Refresh to show/hide pause button
              this.display();
            })
        );

      // Interval and Pause/Resume (only show if auto-sync is enabled)
      if (this.plugin.settings.autoSyncEnabled) {
        new Setting(containerEl)
          .setName('Check for changes from other devices')
          .setDesc('How often auto-sync looks for changes made elsewhere, even when you are not editing. Each check lists your files in QStorage, about one request per 1,000 files.')
          .addDropdown((dropdown) =>
            dropdown
              .addOptions({ '1': 'Every minute', '5': 'Every 5 minutes', '15': 'Every 15 minutes', '60': 'Every hour', '0': 'Never (only on local changes)' })
              .setValue(String(this.plugin.settings.pullIntervalMinutes))
              .onChange(async (value) => {
                this.plugin.settings.pullIntervalMinutes = Number(value);
                await this.plugin.saveSettings();
                this.plugin.autoSyncManager?.setPollInterval(Number(value));
              })
          );

        this.pauseRow = new Setting(containerEl)
          .setClass('aitta-pause')
          .setDesc('Sync Now is available while auto-sync is paused.')
          .addButton(button => {
            this.pauseButton = button.onClick(() => this.plugin.setAutoSyncPaused(!this.plugin.settings.autoSyncPaused));
          });
      }
    }

    // Advanced section (only show if sync engine initialized)
    if (this.plugin.syncEngine) {
      new Setting(containerEl).setName('Advanced').setHeading();

      // Force Full Sync (ADVN-01)
      const forceFullSyncSetting = new Setting(containerEl)
        .setName('Force Full Sync')
        .setDesc('Clears sync metadata and re-analyzes all files. Use if sync state becomes corrupted.');

      let confirmationTimeout: number | null = null;
      let isAwaitingConfirmation = false;

      forceFullSyncSetting.addButton((button) =>
        button
          .setButtonText('Force Full Sync')
          .onClick(async () => {
            if (!isAwaitingConfirmation) {
              // First click: turn red and ask for a second click (ADVN-03)
              isAwaitingConfirmation = true;
              button.setButtonText('Click again to confirm');
              button.setWarning();

              // Reset after 3 seconds
              confirmationTimeout = window.setTimeout(() => {
                isAwaitingConfirmation = false;
                button.setButtonText('Force Full Sync');
                button.buttonEl.removeClass('mod-warning');
                confirmationTimeout = null;
              }, 3000);
            } else {
              // Second click within 3 seconds: execute
              if (confirmationTimeout !== null) {
                window.clearTimeout(confirmationTimeout);
                confirmationTimeout = null;
              }

              isAwaitingConfirmation = false;
              button.buttonEl.removeClass('mod-warning');
              button.setButtonText('Clearing...');
              button.setDisabled(true);

              try {
                await this.plugin.syncEngine!.forceFullSync();
                new Notice('Sync metadata cleared. Starting fresh analysis...');

                // Reset button
                button.setButtonText('Force Full Sync');
                button.setDisabled(false);

                // Trigger normal sync preview (ADVN-04)
                this.plugin.triggerSync();
              } catch (error: any) {
                new Notice(`Failed to clear sync metadata: ${error.message || 'Unknown error'}`);
                button.setButtonText('Force Full Sync');
                button.setDisabled(false);
              }
            }
          })
      );

      // Migration button (ADVN-05) - only show if prefix changed
      if (
        this.plugin.settings.previousBucketPrefix !== '' &&
        this.plugin.settings.previousBucketPrefix !== this.plugin.settings.bucketPrefix
      ) {
        const migrateSetting = new Setting(containerEl)
          .setName('Migrate Files from Old Prefix')
          .setDesc(`Migrate files from "${this.plugin.settings.previousBucketPrefix}" to "${this.plugin.settings.bucketPrefix}". This copies all files to the new prefix location.`);

        migrateSetting.addButton((button) =>
          button
            .setButtonText('Migrate Files from Old Prefix')
            .setCta()
            .onClick(async () => {
              button.setDisabled(true);
              button.setButtonText('Migrating...');

              try {
                const oldPrefix = this.plugin.settings.previousBucketPrefix;
                const newPrefix = this.plugin.settings.bucketPrefix;

                const engine = this.plugin.syncEngine!;
                if (engine.getPrefix() !== newPrefix) {
                  throw new Error('Settings are still being applied, try again in a moment');
                }
                const { copied, failed } = await engine.migratePrefix(
                  oldPrefix,
                  (_current: string, done: number, total: number) => {
                    button.setButtonText(`Migrating... (${done} / ${total})`);
                  }
                );

                if (failed.length > 0) {
                  // Keep the button so the user can retry the failed files.
                  for (const f of failed) logger.error(`Migration failed for ${f.key}: ${f.error}`);
                  new Notice(`Migration: ${copied} files copied, ${failed.length} failed. Retry, or copy the diagnostic report for details.`, 10000);
                  button.setButtonText('Retry migration');
                  button.setDisabled(false);
                  return;
                }

                this.plugin.settings.previousBucketPrefix = '';
                await this.plugin.saveSettings();
                new Notice(`Migration complete: ${copied} files copied`); // ADVN-07

                // Re-render settings to hide migration button
                this.display();
              } catch (error: any) {
                new Notice(`Migration failed: ${error.message || 'Unknown error'}`);
                button.setButtonText('Migrate Files from Old Prefix');
                button.setDisabled(false);
              }
            })
        );
      }
    }

    new Setting(containerEl).setName('Troubleshooting').setHeading();
    new Setting(containerEl)
      .setName('Copy diagnostic report')
      .setDesc('Copies the plugin and Obsidian versions, platform, a settings summary, the last sync result and recent log lines, for a bug report. Keys, the bucket name and the prefix are removed; file names from the log are included, so read it before posting it publicly.')
      .addButton((button) =>
        button
          .setButtonText('Copy diagnostic report')
          .onClick(() => {
            void copyDiagnosticReport(this.app, this.plugin);
          })
      );
    this.refreshSyncStatus();
  }
}
