/**
 * Sync Engine
 *
 * Orchestrates the full sync flow:
 * 1. Analysis: Compare local vs remote vs metadata (via SyncAnalyzer)
 * 2. Execution: Upload/download/delete files with concurrency limit
 * 3. Metadata: Update metadata after successful operations
 * 4. Backup: Persist metadata locally and backup to QStorage
 *
 * Progress callbacks allow UI integration (Phase 3).
 */

import { S3Client } from '@aws-sdk/client-s3';
import type QStorageSyncPlugin from './main';
import { createQStorageClient } from './qstorage-client';
import { FileTransferManager } from './file-transfer';
import { SyncMetadataManager } from './sync-metadata';
import { ExclusionEngine } from './exclusion';
import { SyncAnalyzer } from './sync-analyzer';
import type { SyncPlan, SyncResult, ConflictResolution } from './sync-types';

/**
 * SyncEngine - Orchestrates full sync workflow
 *
 * Manages all sync components and coordinates the sync process.
 */
export class SyncEngine {
  private plugin: QStorageSyncPlugin;
  private client: S3Client | null = null;
  private transferManager: FileTransferManager | null = null;
  private metadataManager: SyncMetadataManager | null = null;
  private exclusionEngine: ExclusionEngine | null = null;

  constructor(plugin: QStorageSyncPlugin) {
    this.plugin = plugin;
  }

  /**
   * Initialize sync engine
   *
   * Creates S3 client, transfer manager, exclusion engine, and metadata manager.
   * Loads sync state from local storage or QStorage backup.
   */
  async initialize(): Promise<void> {
    const settings = this.plugin.settings;

    // Create S3 client
    this.client = createQStorageClient({
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    });

    // Create transfer manager with lazy client factory
    const getClient = () => {
      if (!this.client) {
        throw new Error('S3 client not initialized');
      }
      return this.client;
    };

    const getBucketName = () => this.plugin.settings.bucketName;
    const getBucketPrefix = () => this.plugin.settings.bucketPrefix;

    this.transferManager = new FileTransferManager(
      getClient,
      settings.bucketName,
      settings.bucketPrefix
    );

    // Create exclusion engine from user patterns
    const userPatterns = settings.excludePatterns
      ? settings.excludePatterns.split('\n').filter(p => p.trim() !== '')
      : [];

    this.exclusionEngine = new ExclusionEngine({
      userPatterns,
    });

    // Create metadata manager
    this.metadataManager = new SyncMetadataManager(
      this.plugin,
      getClient,
      getBucketName,
      getBucketPrefix
    );

    // Initialize metadata (load from local or restore from QStorage)
    await this.metadataManager.initialize();
  }

  /**
   * Analyze sync state and produce sync plan
   *
   * This is separate from execution to allow UI preview (Phase 3).
   */
  async analyze(): Promise<SyncPlan> {
    if (!this.transferManager || !this.metadataManager || !this.exclusionEngine) {
      throw new Error('SyncEngine not initialized');
    }

    const analyzer = new SyncAnalyzer(
      this.plugin.app.vault,
      this.transferManager,
      this.metadataManager,
      this.exclusionEngine
    );

    return await analyzer.analyze();
  }

  /**
   * Execute sync plan
   *
   * Processes uploads, downloads, and deletions with concurrency limit.
   * Updates metadata only after successful operations.
   * Backs up metadata to QStorage after completion.
   *
   * @param plan - Sync plan from analyze()
   * @param onProgress - Optional callback for progress updates (current file, done count, total count)
   * @returns Summary of operations performed
   */
  async executePlan(
    plan: SyncPlan,
    onProgress?: (current: string, done: number, total: number) => void
  ): Promise<SyncResult> {
    if (!this.transferManager || !this.metadataManager) {
      throw new Error('SyncEngine not initialized');
    }

    const result: SyncResult = {
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      conflicts: plan.conflicts.length,
      errors: [],
    };

    const total = plan.uploads.length + plan.downloads.length + plan.deletions.length;
    let done = 0;

    // Execute uploads (SYNC-14: concurrency limit 3)
    const uploadTasks = plan.uploads.map(action => async () => {
      try {
        onProgress?.(action.path, done, total);

        // Read file content
        const content = await this.plugin.app.vault.adapter.readBinary(action.path);

        // Get local mtime
        const stat = await this.plugin.app.vault.adapter.stat(action.path);
        const localMtime = stat?.mtime ?? Date.now();

        // Upload file
        await this.transferManager!.upload(action.path, content, localMtime);

        // Update metadata
        this.metadataManager!.updateFileMetadata(action.path, {
          localMtime,
          remoteMtime: localMtime,
          syncedAt: Date.now(),
          size: content.byteLength,
          hash: '', // Hash computation deferred for v1
        });

        result.uploaded++;
        done++;
        onProgress?.(action.path, done, total);
      } catch (error: any) {
        result.errors.push({
          path: action.path,
          error: error.message || 'Unknown error',
        });
        done++;
      }
    });

    await this.transferManager.executeWithConcurrency(uploadTasks, 3);

    // Execute downloads (concurrency limit 3)
    const downloadTasks = plan.downloads.map(action => async () => {
      try {
        onProgress?.(action.path, done, total);

        // Download file
        const { content, remoteMtime } = await this.transferManager!.downloadFile(action.path);

        // Ensure parent directory exists
        const pathParts = action.path.split('/');
        if (pathParts.length > 1) {
          const parentDir = pathParts.slice(0, -1).join('/');
          try {
            await this.plugin.app.vault.adapter.mkdir(parentDir);
          } catch (error) {
            // Directory might already exist, ignore error
          }
        }

        // Write to vault
        await this.plugin.app.vault.adapter.writeBinary(action.path, content);

        // Update metadata
        this.metadataManager!.updateFileMetadata(action.path, {
          localMtime: remoteMtime,
          remoteMtime,
          syncedAt: Date.now(),
          size: content.byteLength,
          hash: '',
        });

        result.downloaded++;
        done++;
        onProgress?.(action.path, done, total);
      } catch (error: any) {
        result.errors.push({
          path: action.path,
          error: error.message || 'Unknown error',
        });
        done++;
      }
    });

    await this.transferManager.executeWithConcurrency(downloadTasks, 3);

    // Execute deletions (sequential - deletions are fast)
    for (const action of plan.deletions) {
      try {
        onProgress?.(action.path, done, total);

        // Delete from remote
        await this.transferManager.deleteRemote(action.path);

        // Remove from metadata
        this.metadataManager.removeFileMetadata(action.path);

        result.deleted++;
        done++;
        onProgress?.(action.path, done, total);
      } catch (error: any) {
        result.errors.push({
          path: action.path,
          error: error.message || 'Unknown error',
        });
        done++;
      }
    }

    // Save metadata (META-05)
    const state = this.metadataManager.getState();
    state.lastSyncedAt = Date.now();
    await this.metadataManager.saveLocal(state);

    // Backup to QStorage (non-blocking, catch errors)
    try {
      await this.metadataManager.backupToQStorage(state);
    } catch (error) {
      console.error('Failed to backup metadata to QStorage:', error);
      // Don't add to errors array - this is not a user-facing error
    }

    return result;
  }

  /**
   * Force full sync by clearing metadata
   *
   * Clears local sync metadata so the next analyze() treats all files as new.
   * Caller should trigger sync preview after this.
   */
  async forceFullSync(): Promise<void> {
    if (!this.metadataManager) {
      throw new Error('SyncEngine not initialized');
    }
    // ADVN-02: Clear local sync metadata
    await this.metadataManager.clearState();
    // After clearing, the next analyze() call will treat all files as new
    // (no metadata = compare mtimes directly)
  }

  /**
   * Migrate files from old bucket prefix to new prefix
   *
   * Copies all objects from oldPrefix to newPrefix using S3 CopyObject.
   * Does not delete old prefix files (user can do that manually).
   *
   * @param oldPrefix - Old bucket prefix
   * @param newPrefix - New bucket prefix
   * @param onProgress - Optional callback for progress updates
   * @returns Number of files copied
   */
  async migratePrefix(
    oldPrefix: string,
    newPrefix: string,
    onProgress?: (current: string, done: number, total: number) => void
  ): Promise<number> {
    if (!this.transferManager) {
      throw new Error('SyncEngine not initialized');
    }

    // List all files under old prefix
    const files = await this.transferManager.listRemoteFilesRaw(oldPrefix);
    const total = files.length;
    let done = 0;

    // Create copy tasks
    const copyTasks = files.map(file => async () => {
      // Extract relative path (strip old prefix)
      const relativePath = file.key.slice(oldPrefix.length);

      // Construct new key (new prefix + relative path)
      const newKey = `${newPrefix}${relativePath}`;

      onProgress?.(relativePath, done, total);

      // Copy object
      await this.transferManager!.copyObject(file.key, newKey);

      done++;
      onProgress?.(relativePath, done, total);
    });

    // Execute with concurrency limit
    await this.transferManager.executeWithConcurrency(copyTasks, 3);

    return total;
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    this.client = null;
    this.transferManager = null;
    this.metadataManager = null;
    this.exclusionEngine = null;
  }
}
