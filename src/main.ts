import { Plugin, Notice } from 'obsidian';
import { QStorageSyncSettings, DEFAULT_SETTINGS, QStorageSyncSettingTab } from './settings';
import { SyncEngine } from './sync-engine';
import { SyncPreviewModal } from './sync-preview-modal';
import { SyncStatusBar } from './status-bar';
import { AutoSyncManager } from './auto-sync';

export default class QStorageSyncPlugin extends Plugin {
  settings!: QStorageSyncSettings;
  syncEngine: SyncEngine | null = null;
  statusBar: SyncStatusBar | null = null;
  autoSyncManager: AutoSyncManager | null = null;

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new QStorageSyncSettingTab(this.app, this));

    // Create status bar with click-to-settings handler
    this.statusBar = new SyncStatusBar(this, () => {
      (this.app as any).setting.open();
      (this.app as any).setting.openTabById(this.manifest.id);
    });

    // Set initial status based on configuration
    const isConfigured = this.settings.accessKeyId && this.settings.secretAccessKey && this.settings.bucketName;
    if (isConfigured) {
      this.statusBar.setStatus('synced');
    } else {
      this.statusBar.setStatus('not-configured');
    }

    // Initialize sync engine if credentials are configured
    if (isConfigured) {
      this.syncEngine = new SyncEngine(this);
      await this.syncEngine.initialize();
    }

    // Create auto-sync manager
    this.autoSyncManager = new AutoSyncManager(
      this,
      () => this.syncEngine,
      this.statusBar,
      () => {
        // Conflict callback: status bar is already updated by AutoSyncManager
        // This is just a placeholder for future extensibility
        this.statusBar?.setStatus('paused');
      }
    );

    // Restore auto-sync state from settings
    if (this.settings.autoSyncEnabled && this.syncEngine) {
      this.autoSyncManager.enable();
      if (this.settings.autoSyncPaused) {
        this.autoSyncManager.pause();
      } else {
        // Auto-sync is active and ready
        this.statusBar.setStatus('synced');
      }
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
    // Clean up auto-sync manager
    this.autoSyncManager?.destroy();

    // Clean up status bar
    this.statusBar?.destroy();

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

      // Re-register auto-sync if it was enabled
      if (this.settings.autoSyncEnabled && this.autoSyncManager) {
        const wasPaused = this.autoSyncManager.isPaused();
        this.autoSyncManager.disable();
        this.autoSyncManager.enable();
        if (wasPaused) {
          this.autoSyncManager.pause();
        }
      }

      // Update status bar
      this.statusBar?.setStatus('synced');
    } else {
      // No credentials configured
      this.statusBar?.setStatus('not-configured');
    }
  }

  /**
   * Update sync status after manual or auto sync completes
   */
  updateSyncStatus(status: 'synced' | 'error', detail?: string): void {
    if (status === 'synced') {
      const timeStr = this.statusBar?.formatLastSyncTime(Date.now()) || '';
      this.statusBar?.setStatus('synced', timeStr);
    } else {
      this.statusBar?.setStatus('error', detail);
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

    // Update status bar to show syncing
    this.statusBar?.setStatus('syncing');

    // Open sync preview modal
    new SyncPreviewModal(this.app, this.syncEngine, this).open();
  }
}
