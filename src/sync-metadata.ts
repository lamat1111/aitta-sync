/**
 * Sync Metadata Manager
 *
 * Persists this device's sync state in the plugin folder
 * (`<configDir>/plugins/<plugin id>/sync-state.json`).
 *
 * The state is deliberately local-only and bound to one bucket + prefix.
 * v1.0 also backed it up to the bucket and restored it on devices without
 * local state, but that state described ANOTHER device's files: an empty new
 * vault then read as "the user deleted everything" and wiped the bucket.
 * A device without state now does a first-sync comparison instead.
 *
 * Metadata updates must only occur after successful sync operations (META-05).
 * This is enforced by the caller (sync engine), not by this class.
 */

import type AittaPlugin from './main';
import type { SyncState, FileMetadata, RemoteListing } from './sync-types';
import { logger } from './logger';
import { canonicalPath } from './path-names';

const STATE_VERSION = 2;

/**
 * Key sync history by canonical (NFC) path. State written before that may hold
 * an NFD key (iOS, macOS). If two entries collapse into one name, both are
 * dropped: no history means a first-sync comparison, which never deletes.
 */
function canonicalFiles(files: Record<string, FileMetadata>): Record<string, FileMetadata> {
  const out: Record<string, FileMetadata> = {};
  const clashes = new Set<string>();
  for (const [key, meta] of Object.entries(files)) {
    const path = canonicalPath(key);
    if (path in out) clashes.add(path);
    out[path] = { ...meta, path };
  }
  for (const path of clashes) {
    logger.warn(`Sync history for "${path}" existed under two Unicode forms; dropped, it will be compared afresh.`);
    delete out[path];
  }
  return out;
}

export class SyncMetadataManager {
  private state: SyncState | null = null;

  constructor(
    private plugin: AittaPlugin,
    private getTarget: () => string
  ) {}

  private get statePath(): string {
    const dir = this.plugin.manifest?.dir
      ?? `${this.plugin.app.vault.configDir}/plugins/${this.plugin.manifest?.id ?? 'aitta-sync'}`;
    return `${dir}/sync-state.json`;
  }

  /**
   * Load sync state from local storage (META-01, META-06).
   * Returns empty state if the file is missing, unreadable, or written for a
   * different bucket/prefix.
   */
  async loadLocal(): Promise<SyncState> {
    const target = this.getTarget();
    let content: string;
    try {
      content = await this.plugin.app.vault.adapter.read(this.statePath);
    } catch {
      return this.createEmptyState();
    }

    try {
      const state = JSON.parse(content) as SyncState;
      if (state.target !== target || typeof state.files !== 'object' || state.files === null) {
        logger.info('Sync state belongs to another bucket/prefix or an older version; starting fresh.');
        return this.createEmptyState();
      }
      state.files = canonicalFiles(state.files);
      return state;
    } catch (error) {
      logger.warn('Failed to parse local sync state; starting fresh:', error);
      return this.createEmptyState();
    }
  }

  async saveLocal(state: SyncState): Promise<void> {
    state.target = this.getTarget();
    state.version = STATE_VERSION;
    await this.plugin.app.vault.adapter.write(this.statePath, JSON.stringify(state, null, 2));
    this.state = state;
  }

  async initialize(): Promise<SyncState> {
    this.state = await this.loadLocal();
    return this.state;
  }

  getFileMetadata(path: string): FileMetadata | undefined {
    return this.getState().files[canonicalPath(path)];
  }

  /** Update file metadata in memory. Caller must call saveLocal() after batch updates. */
  updateFileMetadata(rawPath: string, metadata: Partial<FileMetadata>): void {
    const path = canonicalPath(rawPath);
    const state = this.getState();
    const existing = state.files[path] || {
      path,
      localMtime: 0,
      remoteMtime: 0,
      hash: '',
      syncedAt: 0,
      size: 0,
    };
    // A recorded listing fingerprint describes the previous remote version.
    state.files[path] = {
      ...existing, pendingRestoreMtime: undefined, remoteListing: undefined, remoteDeletionSeenAt: undefined,
      configSyncPaused: undefined, ...metadata, path,
    };
  }

  /**
   * Remember that the file went missing remotely as a deletion (at), or forget
   * it once the file is back (undefined). Returns whether the record changed.
   */
  markRemoteDeletionSeen(rawPath: string, at: number | undefined): boolean {
    const record = this.getState().files[canonicalPath(rawPath)];
    if (!record || (record.remoteDeletionSeenAt === undefined) === (at === undefined)) return false;
    if (at === undefined) delete record.remoteDeletionSeenAt;
    else record.remoteDeletionSeenAt = at;
    return true;
  }

  /**
   * Remember the listing fingerprint of a remote object whose mtime was just
   * confirmed. Ignored unless it still describes the record's remoteMtime.
   * Returns whether the record changed. Caller must call saveLocal().
   */
  recordRemoteListing(rawPath: string, listing: RemoteListing): boolean {
    const record = this.getState().files[canonicalPath(rawPath)];
    if (!record || record.remoteMtime !== listing.mtime || record.pendingRestoreMtime !== undefined) return false;
    const old = record.remoteListing;
    if (old && old.etag === listing.etag && old.size === listing.size
      && old.lastModified === listing.lastModified && old.mtime === listing.mtime) return false;
    record.remoteListing = { ...listing };
    return true;
  }

  /** Remove file metadata in memory. Caller must call saveLocal() after batch updates. */
  removeFileMetadata(path: string): void {
    delete this.getState().files[canonicalPath(path)];
  }

  getState(): SyncState {
    if (!this.state) {
      throw new Error('SyncMetadataManager not initialized');
    }
    return this.state;
  }

  /** Reset to empty state and save (Force Full Sync). */
  async clearState(): Promise<void> {
    const state = this.createEmptyState();
    state.lastTrashPruneAt = this.getState().lastTrashPruneAt;
    await this.saveLocal(state);
  }

  private createEmptyState(): SyncState {
    return {
      version: STATE_VERSION,
      lastSyncedAt: 0,
      target: this.getTarget(),
      files: {},
    };
  }
}
