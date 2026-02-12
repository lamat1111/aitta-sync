/**
 * Sync Analyzer
 *
 * Implements the core sync analysis algorithm that compares local vault files,
 * remote QStorage files, and sync metadata to produce a comprehensive sync plan.
 *
 * Coverage:
 * - SYNC-01: Files with matching mtimes marked unchanged
 * - SYNC-02: Files with newer local mtime queued for upload
 * - SYNC-03: Files with newer remote mtime queued for download
 * - SYNC-04: Files changed on both sides flagged as conflicts
 * - SYNC-05: New local files queued for upload
 * - SYNC-06: New remote files queued for download
 * - SYNC-07: Deleted local files trigger remote deletion
 * - SYNC-08: File renames handled as delete old + upload new (automatic)
 */

import type { Vault } from 'obsidian';
import type { FileTransferManager } from './file-transfer';
import type { SyncMetadataManager } from './sync-metadata';
import type { ExclusionEngine } from './exclusion';
import type { SyncPlan, SyncAction } from './sync-types';

// Tolerance for mtime comparison (1 second)
const MTIME_TOLERANCE_MS = 1000;

interface LocalFileInfo {
  mtime: number;
  size: number;
}

interface RemoteFileInfo {
  lastModified: Date;
  size: number;
}

/**
 * SyncAnalyzer - Analyzes sync state and produces sync plan
 *
 * Compares three sources of truth:
 * 1. Local vault files (via Obsidian Vault API)
 * 2. Remote QStorage files (via FileTransferManager)
 * 3. Sync metadata (last known state via SyncMetadataManager)
 *
 * Produces a SyncPlan with categorized actions.
 */
export class SyncAnalyzer {
  private vault: Vault;
  private transferManager: FileTransferManager;
  private metadataManager: SyncMetadataManager;
  private exclusionEngine: ExclusionEngine;

  constructor(
    vault: Vault,
    transferManager: FileTransferManager,
    metadataManager: SyncMetadataManager,
    exclusionEngine: ExclusionEngine
  ) {
    this.vault = vault;
    this.transferManager = transferManager;
    this.metadataManager = metadataManager;
    this.exclusionEngine = exclusionEngine;
  }

  /**
   * Analyze sync state and produce sync plan
   *
   * Algorithm:
   * 1. Gather local files from vault
   * 2. Gather remote files from QStorage
   * 3. Load sync metadata
   * 4. Compare and classify each file
   * 5. Return comprehensive sync plan
   */
  async analyze(): Promise<SyncPlan> {
    // Step 1: Gather local files
    const localFiles = await this.gatherLocalFiles();

    // Step 2: Gather remote files
    const remoteFiles = await this.gatherRemoteFiles();

    // Step 3: Load sync metadata
    const syncState = this.metadataManager.getState();

    // Step 4: Build union of all paths
    const allPaths = new Set<string>();
    for (const path of localFiles.keys()) {
      allPaths.add(path);
    }
    for (const path of remoteFiles.keys()) {
      allPaths.add(path);
    }
    for (const path of Object.keys(syncState.files)) {
      allPaths.add(path);
    }

    // Step 5: Classify each file
    const uploads: SyncAction[] = [];
    const downloads: SyncAction[] = [];
    const deletions: SyncAction[] = [];
    const conflicts: SyncAction[] = [];
    const unchanged: SyncAction[] = [];

    // Collect paths that need remote mtime lookup
    const pathsNeedingRemoteMtime: string[] = [];
    for (const path of allPaths) {
      const hasLocal = localFiles.has(path);
      const hasRemote = remoteFiles.has(path);
      if (hasLocal && hasRemote) {
        pathsNeedingRemoteMtime.push(path);
      }
    }

    // Batch fetch remote mtimes (optimization for SYNC-10)
    const remoteMtimes = await this.getRemoteMtimes(pathsNeedingRemoteMtime);

    // Classify each file
    for (const path of allPaths) {
      const hasLocal = localFiles.has(path);
      const hasRemote = remoteFiles.has(path);
      const metadata = syncState.files[path];

      const action = this.classifyFile(
        path,
        hasLocal ? localFiles.get(path)! : null,
        hasRemote ? remoteFiles.get(path)! : null,
        hasRemote ? remoteMtimes.get(path) : undefined,
        metadata
      );

      if (action) {
        switch (action.type) {
          case 'upload':
            uploads.push(action);
            break;
          case 'download':
            downloads.push(action);
            break;
          case 'delete_remote':
            deletions.push(action);
            break;
          case 'conflict':
            conflicts.push(action);
            break;
          case 'unchanged':
            unchanged.push(action);
            break;
        }
      }
    }

    // Count excluded files
    const allVaultFiles = this.vault.getFiles().map(f => f.path);
    const excludedCount = this.exclusionEngine.getExcludedCount(allVaultFiles);

    return {
      uploads,
      downloads,
      deletions,
      conflicts,
      unchanged,
      excludedCount,
    };
  }

  /**
   * Gather local files from vault
   *
   * Returns Map of path -> { mtime, size }
   * Filters out excluded files.
   */
  private async gatherLocalFiles(): Promise<Map<string, LocalFileInfo>> {
    const localFiles = new Map<string, LocalFileInfo>();

    const files = this.vault.getFiles();
    for (const file of files) {
      const path = file.path;

      // Filter excluded files
      if (this.exclusionEngine.isExcluded(path)) {
        continue;
      }

      const stat = await this.vault.adapter.stat(path);
      if (!stat) {
        continue;
      }

      localFiles.set(path, {
        mtime: stat.mtime,
        size: stat.size,
      });
    }

    return localFiles;
  }

  /**
   * Gather remote files from QStorage
   *
   * Returns Map of path -> { lastModified, size }
   * Filters out excluded files and .sync-metadata.json.
   */
  private async gatherRemoteFiles(): Promise<Map<string, RemoteFileInfo>> {
    const remoteFiles = new Map<string, RemoteFileInfo>();

    const files = await this.transferManager.listRemoteFiles();
    for (const file of files) {
      const path = file.key;

      // Filter excluded files
      if (this.exclusionEngine.isExcluded(path)) {
        continue;
      }

      // Filter out sync metadata backup file
      if (path === '.sync-metadata.json') {
        continue;
      }

      remoteFiles.set(path, {
        lastModified: file.lastModified,
        size: file.size,
      });
    }

    return remoteFiles;
  }

  /**
   * Batch fetch remote mtimes using HeadObject
   *
   * Optimization: Uses concurrent requests with limit to avoid overwhelming QStorage.
   * Only called for files that need mtime comparison (both exist locally and remotely).
   */
  private async getRemoteMtimes(paths: string[]): Promise<Map<string, number>> {
    const mtimes = new Map<string, number>();

    if (paths.length === 0) {
      return mtimes;
    }

    // Create tasks for batched HeadObject calls
    const tasks = paths.map(path => async () => {
      try {
        const result = await this.transferManager.headFile(path);
        if (result) {
          mtimes.set(path, result.remoteMtime);
        }
      } catch (error) {
        // If head fails, skip this file (will be handled as having no remote mtime)
        console.warn(`Failed to get remote mtime for ${path}:`, error);
      }
    });

    // Execute with concurrency limit (3 concurrent requests)
    await this.transferManager.executeWithConcurrency(tasks, 3);

    return mtimes;
  }

  /**
   * Classify a single file into sync action
   *
   * Implements the decision tree for SYNC-01 through SYNC-08.
   */
  private classifyFile(
    path: string,
    local: LocalFileInfo | null,
    remote: RemoteFileInfo | null,
    remoteMtime: number | undefined,
    metadata: any
  ): SyncAction | null {
    const hasLocal = local !== null;
    const hasRemote = remote !== null;
    const hasMetadata = metadata !== undefined;

    // Case a: New local file (SYNC-05)
    if (hasLocal && !hasRemote && !hasMetadata) {
      return {
        type: 'upload',
        path,
        localMtime: local!.mtime,
        size: local!.size,
        reason: 'new local file',
      };
    }

    // Case b: New remote file (SYNC-06)
    if (!hasLocal && hasRemote && !hasMetadata) {
      return {
        type: 'download',
        path,
        remoteMtime: remoteMtime || 0,
        size: remote!.size,
        reason: 'new remote file',
      };
    }

    // Case c: Deleted locally (SYNC-07)
    if (!hasLocal && hasRemote && hasMetadata) {
      return {
        type: 'delete_remote',
        path,
        reason: 'deleted locally',
      };
    }

    // Case d: Deleted remotely (re-upload local file for safety)
    if (hasLocal && !hasRemote && hasMetadata) {
      return {
        type: 'upload',
        path,
        localMtime: local!.mtime,
        size: local!.size,
        reason: 're-uploading — file was removed from remote',
      };
    }

    // Case e: Both exist, check mtimes (SYNC-01, SYNC-02, SYNC-03, SYNC-04)
    if (hasLocal && hasRemote) {
      const localMtime = local!.mtime;
      const remoteFileMtime = remoteMtime || 0;

      if (hasMetadata) {
        // Have metadata: use three-way comparison
        const metaLocalMtime = metadata.localMtime;
        const metaRemoteMtime = metadata.remoteMtime;

        const localChanged = !this.mtimesEqual(localMtime, metaLocalMtime);
        const remoteChanged = !this.mtimesEqual(remoteFileMtime, metaRemoteMtime);

        if (localChanged && remoteChanged) {
          // SYNC-04: Both changed since last sync (conflict)
          return {
            type: 'conflict',
            path,
            localMtime,
            remoteMtime: remoteFileMtime,
            size: local!.size,
            reason: 'both local and remote changed since last sync',
          };
        } else if (localChanged) {
          // SYNC-02: Only local changed
          return {
            type: 'upload',
            path,
            localMtime,
            size: local!.size,
            reason: 'local file newer',
          };
        } else if (remoteChanged) {
          // SYNC-03: Only remote changed
          return {
            type: 'download',
            path,
            remoteMtime: remoteFileMtime,
            size: remote!.size,
            reason: 'remote file newer',
          };
        } else {
          // SYNC-01: Unchanged
          return {
            type: 'unchanged',
            path,
            localMtime,
            remoteMtime: remoteFileMtime,
            size: local!.size,
            reason: 'no changes since last sync',
          };
        }
      } else {
        // No metadata: compare local vs remote mtimes directly
        if (localMtime > remoteFileMtime + MTIME_TOLERANCE_MS) {
          return {
            type: 'upload',
            path,
            localMtime,
            size: local!.size,
            reason: 'local file newer (no prior sync)',
          };
        } else if (remoteFileMtime > localMtime + MTIME_TOLERANCE_MS) {
          return {
            type: 'download',
            path,
            remoteMtime: remoteFileMtime,
            size: remote!.size,
            reason: 'remote file newer (no prior sync)',
          };
        } else {
          return {
            type: 'unchanged',
            path,
            localMtime,
            remoteMtime: remoteFileMtime,
            size: local!.size,
            reason: 'mtimes match (no prior sync)',
          };
        }
      }
    }

    // Edge case: file only in metadata (shouldn't happen, but handle gracefully)
    // This means file was synced before but is now deleted on both sides
    return null;
  }

  /**
   * Compare two mtimes with tolerance
   *
   * Accounts for filesystem rounding (1 second tolerance).
   */
  private mtimesEqual(mtime1: number, mtime2: number): boolean {
    return Math.abs(mtime1 - mtime2) <= MTIME_TOLERANCE_MS;
  }
}
