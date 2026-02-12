/**
 * Sync Metadata Manager
 *
 * Manages synchronization state persistence:
 * - Local storage in .obsidian/plugins/qstorage-sync/sync-state.json
 * - QStorage backup as .sync-metadata.json
 * - Lifecycle: load local -> fallback to QStorage -> initialize empty
 *
 * Important: Metadata updates must only occur after successful sync operations.
 * This is enforced by the caller (sync engine), not by this class.
 */

import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import type QStorageSyncPlugin from './main';
import type { SyncState, FileMetadata } from './sync-types';

const SYNC_STATE_PATH = '.obsidian/plugins/qstorage-sync/sync-state.json';
const QSTORAGE_METADATA_KEY = '.sync-metadata.json';

/**
 * SyncMetadataManager - Load/save sync state locally and backup/restore to QStorage
 *
 * Lifecycle (META-04, META-05):
 * - initialize(): On plugin load, try loadLocal() first. If empty, try restoreFromQStorage().
 * - Metadata updates only after successful sync operations (enforced by caller).
 */
export class SyncMetadataManager {
  private plugin: QStorageSyncPlugin;
  private getClient: () => S3Client;
  private getBucketName: () => string;
  private getBucketPrefix: () => string;
  private state: SyncState | null = null;

  constructor(
    plugin: QStorageSyncPlugin,
    getClient: () => S3Client,
    getBucketName: () => string,
    getBucketPrefix: () => string
  ) {
    this.plugin = plugin;
    this.getClient = getClient;
    this.getBucketName = getBucketName;
    this.getBucketPrefix = getBucketPrefix;
  }

  /**
   * Load sync state from local storage (META-01, META-06)
   *
   * Reads .obsidian/plugins/qstorage-sync/sync-state.json
   * Returns empty state if file doesn't exist.
   */
  async loadLocal(): Promise<SyncState> {
    try {
      const content = await this.plugin.app.vault.adapter.read(SYNC_STATE_PATH);
      const state = JSON.parse(content) as SyncState;
      return state;
    } catch (error: any) {
      // File doesn't exist or is invalid - return empty state
      if (error.code === 'ENOENT' || error.name === 'ENOENT') {
        return this.createEmptyState();
      }
      // For other errors (parse errors, etc.), also return empty state
      console.warn('Failed to load local sync state:', error);
      return this.createEmptyState();
    }
  }

  /**
   * Save sync state to local storage (META-01, META-06)
   *
   * Writes to .obsidian/plugins/qstorage-sync/sync-state.json
   */
  async saveLocal(state: SyncState): Promise<void> {
    const content = JSON.stringify(state, null, 2);
    await this.plugin.app.vault.adapter.write(SYNC_STATE_PATH, content);
    this.state = state;
  }

  /**
   * Backup sync state to QStorage (META-03)
   *
   * Uploads state as .sync-metadata.json to QStorage.
   * Uses bucket prefix: {prefix}.sync-metadata.json
   */
  async backupToQStorage(state: SyncState): Promise<void> {
    const client = this.getClient();
    const bucketName = this.getBucketName();
    const prefix = this.getBucketPrefix();

    // Construct S3 key with prefix
    const key = `${prefix}${QSTORAGE_METADATA_KEY}`;

    const command = new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: JSON.stringify(state, null, 2),
      ContentType: 'application/json',
    });

    await client.send(command);
  }

  /**
   * Restore sync state from QStorage (META-04)
   *
   * Downloads .sync-metadata.json from QStorage.
   * Returns null if object doesn't exist.
   */
  async restoreFromQStorage(): Promise<SyncState | null> {
    const client = this.getClient();
    const bucketName = this.getBucketName();
    const prefix = this.getBucketPrefix();

    // Construct S3 key with prefix
    const key = `${prefix}${QSTORAGE_METADATA_KEY}`;

    try {
      const command = new GetObjectCommand({
        Bucket: bucketName,
        Key: key,
      });

      const response = await client.send(command);

      if (!response.Body) {
        return null;
      }

      // Convert body to string and parse JSON
      const content = await response.Body.transformToString();
      const state = JSON.parse(content) as SyncState;
      return state;
    } catch (error: any) {
      // Return null if object doesn't exist (NoSuchKey/404)
      if (
        error.name === 'NoSuchKey' ||
        error.name === 'NotFound' ||
        error.$metadata?.httpStatusCode === 404
      ) {
        return null;
      }
      // Re-throw other errors
      throw error;
    }
  }

  /**
   * Initialize sync state (META-04, META-05)
   *
   * Lifecycle on plugin load:
   * 1. Try loadLocal() first
   * 2. If empty (no files), try restoreFromQStorage()
   * 3. If neither exists, return fresh empty state
   *
   * Sets internal state reference.
   */
  async initialize(): Promise<SyncState> {
    // Try loading from local storage first
    const localState = await this.loadLocal();

    // If local state has files, use it
    if (Object.keys(localState.files).length > 0) {
      this.state = localState;
      return localState;
    }

    // Local state is empty, try restoring from QStorage
    const remoteState = await this.restoreFromQStorage();

    if (remoteState && Object.keys(remoteState.files).length > 0) {
      // Save restored state locally
      await this.saveLocal(remoteState);
      this.state = remoteState;
      return remoteState;
    }

    // Neither local nor remote has data, return fresh empty state
    this.state = localState;
    return localState;
  }

  /**
   * Get file metadata for a specific path
   */
  getFileMetadata(path: string): FileMetadata | undefined {
    if (!this.state) {
      throw new Error('SyncMetadataManager not initialized');
    }
    return this.state.files[path];
  }

  /**
   * Update file metadata (in-memory)
   *
   * Caller must call saveLocal() after batch updates.
   */
  updateFileMetadata(path: string, metadata: Partial<FileMetadata>): void {
    if (!this.state) {
      throw new Error('SyncMetadataManager not initialized');
    }

    const existing = this.state.files[path] || {
      path,
      localMtime: 0,
      remoteMtime: 0,
      hash: '',
      syncedAt: 0,
      size: 0,
    };

    this.state.files[path] = {
      ...existing,
      ...metadata,
      path, // Ensure path is always set correctly
    };
  }

  /**
   * Remove file metadata (for deleted files)
   *
   * Caller must call saveLocal() after batch updates.
   */
  removeFileMetadata(path: string): void {
    if (!this.state) {
      throw new Error('SyncMetadataManager not initialized');
    }
    delete this.state.files[path];
  }

  /**
   * Get current state reference (for batch operations)
   */
  getState(): SyncState {
    if (!this.state) {
      throw new Error('SyncMetadataManager not initialized');
    }
    return this.state;
  }

  /**
   * Clear sync state - resets to empty state and saves locally
   * Used for Force Full Sync feature
   */
  async clearState(): Promise<void> {
    this.state = this.createEmptyState();
    await this.saveLocal(this.state);
  }

  /**
   * Create empty initial state
   */
  private createEmptyState(): SyncState {
    return {
      version: 1,
      lastSyncedAt: 0,
      files: {},
    };
  }
}
