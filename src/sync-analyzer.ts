/**
 * Sync Analyzer
 *
 * Compares local vault files, remote QStorage files, and this device's sync
 * metadata (the state of each file at its last successful sync) to produce a
 * SyncPlan.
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
 *
 * Deletions only propagate when the other side is unchanged since the last
 * sync; an edit always wins over a deletion.
 *
 * Without sync history (new device, Force Full Sync, new prefix), a file that
 * exists on both sides is never overwritten blindly: identical content is
 * recorded as in sync, differing content becomes a conflict.
 */

import type { Vault } from 'obsidian';
import type { FileTransferManager } from './file-transfer';
import type { SyncMetadataManager } from './sync-metadata';
import type { ExclusionEngine } from './exclusion';
import type { FileMetadata, SyncPlan, SyncAction } from './sync-types';
import { withRetry } from './error-handler';

// Tolerance for mtime comparison (filesystem rounding)
export const MTIME_TOLERANCE_MS = 1000;

// Metadata backup written by v1.0. No longer used, but old objects may exist.
export const LEGACY_METADATA_KEY = '.sync-metadata.json';

// Written and deleted by Test Connection; never sync it if a delete failed.
export const WRITE_TEST_KEY = '.qstorage-sync-write-test';

interface LocalFileInfo {
  mtime: number;
  size: number;
}

interface RemoteFileInfo {
  lastModified: Date;
  size: number;
}

export function mtimesEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= MTIME_TOLERANCE_MS;
}

/**
 * Decide whether a plan's deletions look like an accident (empty vault, emptied
 * bucket, a large share of the vault) rather than normal housekeeping.
 */
export function isMassDeletion(
  deletionCount: number,
  trackedFileCount: number,
  localFileCount: number,
  remoteFileCount: number
): boolean {
  if (deletionCount === 0) return false;
  if (localFileCount === 0 || remoteFileCount === 0) return true;
  if (deletionCount > 50) return true;
  return deletionCount >= 5 && deletionCount >= trackedFileCount * 0.25;
}

// Byte comparison holds both copies in memory; larger files are not compared.
export const MAX_COMPARE_BYTES = 10 * 1024 * 1024;

/** Comparison result: identical, different, or too large to compare. */
export type ContentMatch = boolean | 'too-large';

/** Remembers comparisons across analyses, keyed by path + size + both mtimes. */
export type ContentCompareCache = Map<string, ContentMatch>;

export class SyncAnalyzer {
  constructor(
    private vault: Vault,
    private transferManager: FileTransferManager,
    private metadataManager: SyncMetadataManager,
    private exclusionEngine: ExclusionEngine,
    private compareCache: ContentCompareCache = new Map()
  ) {}

  async analyze(): Promise<SyncPlan> {
    const { files: localFiles, unreadable: localUnreadable } = await this.gatherLocalFiles();
    const remoteFiles = await this.gatherRemoteFiles();
    const syncState = this.metadataManager.getState();

    const allPaths = new Set<string>([
      ...localFiles.keys(),
      ...remoteFiles.keys(),
      ...Object.keys(syncState.files).filter(p => !this.exclusionEngine.isExcluded(p)),
    ]);

    // Remote mtime is needed whenever there is something to compare it with.
    const pathsNeedingRemoteMtime = new Set([...allPaths].filter(
      p => remoteFiles.has(p) && (localFiles.has(p) || syncState.files[p] !== undefined)
    ));
    const remoteMtimes = await this.getRemoteMtimes([...pathsNeedingRemoteMtime]);

    // No history, both sides present, same size, different mtimes: compare bytes.
    const contentChecks = [...allPaths].filter(p => {
      const local = localFiles.get(p), remote = remoteFiles.get(p), r = remoteMtimes.get(p);
      return !syncState.files[p] && local !== undefined && remote !== undefined && r !== undefined
        && local.size === remote.size && !mtimesEqual(local.mtime, r);
    });
    const sameContent = await this.compareContents(contentChecks, localFiles, remoteMtimes);

    const plan: SyncPlan = {
      uploads: [],
      downloads: [],
      deletions: [],
      localDeletions: [],
      conflicts: [],
      unchanged: [],
      staleMetadata: [],
      unreadable: [],
      excludedCount: 0,
      localFileCount: localFiles.size,
      remoteFileCount: remoteFiles.size,
      trackedFileCount: Object.keys(syncState.files).length,
      massDeletion: false,
    };

    for (const path of allPaths) {
      // A file that could not be stat'ed is not "missing": never turn it into a deletion.
      if (localUnreadable.has(path)) {
        plan.unreadable.push(path);
        continue;
      }

      const local = localFiles.get(path) ?? null;
      const remote = remoteFiles.get(path) ?? null;
      const metadata = syncState.files[path];

      if (!local && !remote) {
        plan.staleMetadata.push(path);
        continue;
      }

      let remoteMtime: number | null = null;
      if (remote) {
        const known = remoteMtimes.get(path);
        if (known === undefined && pathsNeedingRemoteMtime.has(path)) {
          // Could not read the remote mtime: never guess, leave the file alone.
          plan.unreadable.push(path);
          continue;
        }
        remoteMtime = known ?? remote.lastModified.getTime();
      }

      const action = this.classifyFile(path, local, remote, remoteMtime, metadata, sameContent.get(path));
      if (action.type === 'unchanged' && action.reason.startsWith('skipped:')) {
        plan.unreadable.push(path);
        continue;
      }
      switch (action.type) {
        case 'upload': plan.uploads.push(action); break;
        case 'download': plan.downloads.push(action); break;
        case 'delete_remote': plan.deletions.push(action); break;
        case 'delete_local': plan.localDeletions.push(action); break;
        case 'conflict': plan.conflicts.push(action); break;
        case 'unchanged': plan.unchanged.push(action); break;
      }
    }

    const allVaultFiles = this.vault.getFiles().map(f => f.path);
    plan.excludedCount = this.exclusionEngine.getExcludedCount(allVaultFiles);
    plan.massDeletion = isMassDeletion(
      plan.deletions.length + plan.localDeletions.length,
      plan.trackedFileCount,
      plan.localFileCount,
      plan.remoteFileCount
    );

    return plan;
  }

  private async gatherLocalFiles(): Promise<{ files: Map<string, LocalFileInfo>; unreadable: Set<string> }> {
    const files = new Map<string, LocalFileInfo>();
    const unreadable = new Set<string>();
    for (const file of this.vault.getFiles()) {
      if (this.exclusionEngine.isExcluded(file.path)) continue;
      let stat = null;
      try {
        stat = await this.vault.adapter.stat(file.path);
      } catch (error) {
        console.warn(`[QStorage Sync] Could not stat ${file.path}:`, error);
      }
      if (!stat) {
        unreadable.add(file.path);
        continue;
      }
      files.set(file.path, { mtime: stat.mtime, size: stat.size });
    }
    return { files, unreadable };
  }

  /** For each path, whether local and remote bytes are identical (absent = could not compare). */
  private async compareContents(
    paths: string[],
    localFiles: Map<string, LocalFileInfo>,
    remoteMtimes: Map<string, number>
  ): Promise<Map<string, ContentMatch>> {
    const result = new Map<string, ContentMatch>();
    const tasks = paths.map(path => async () => {
      const local = localFiles.get(path)!;
      const key = `${path}|${local.size}|${local.mtime}|${remoteMtimes.get(path)}`;
      const cached = this.compareCache.get(key);
      if (cached !== undefined) {
        result.set(path, cached);
        return;
      }
      if (local.size > MAX_COMPARE_BYTES) {
        result.set(path, 'too-large');
        return;
      }
      try {
        const localBytes = new Uint8Array(await this.vault.adapter.readBinary(path));
        const { content } = await withRetry(() => this.transferManager.downloadFile(path));
        const remoteBytes = new Uint8Array(content);
        const same = localBytes.length === remoteBytes.length && localBytes.every((b, i) => b === remoteBytes[i]);
        this.compareCache.set(key, same);
        result.set(path, same);
      } catch (error) {
        console.warn(`[QStorage Sync] Could not compare ${path}:`, error);
      }
    });
    await this.transferManager.executeWithConcurrency(tasks, 3);
    return result;
  }

  private async gatherRemoteFiles(): Promise<Map<string, RemoteFileInfo>> {
    const remoteFiles = new Map<string, RemoteFileInfo>();
    const files = await withRetry(() => this.transferManager.listRemoteFiles());
    for (const file of files) {
      const path = file.key;
      // Skip folder markers (created by some S3 consoles) and the legacy backup.
      if (path === '' || path.endsWith('/') || path === LEGACY_METADATA_KEY || path === WRITE_TEST_KEY) continue;
      if (this.exclusionEngine.isExcluded(path)) continue;
      remoteFiles.set(path, { lastModified: file.lastModified, size: file.size });
    }
    return remoteFiles;
  }

  private async getRemoteMtimes(paths: string[]): Promise<Map<string, number>> {
    const mtimes = new Map<string, number>();
    const tasks = paths.map(path => async () => {
      try {
        const result = await withRetry(() => this.transferManager.headFile(path));
        if (result) mtimes.set(path, result.remoteMtime);
      } catch (error) {
        console.warn(`[QStorage Sync] Failed to get remote mtime for ${path}:`, error);
      }
    });
    await this.transferManager.executeWithConcurrency(tasks, 3);
    return mtimes;
  }

  private classifyFile(
    path: string,
    local: LocalFileInfo | null,
    remote: RemoteFileInfo | null,
    remoteMtime: number | null,
    metadata: FileMetadata | undefined,
    sameContent: ContentMatch | undefined
  ): SyncAction {
    const localMtime = local ? local.mtime : null;
    const base = { path, localMtime, remoteMtime };

    // No metadata: this device never synced this file.
    if (!metadata) {
      if (local && !remote) {
        return { ...base, type: 'upload', size: local.size, reason: 'new local file' };
      }
      if (!local && remote) {
        return { ...base, type: 'download', size: remote.size, reason: 'new remote file' };
      }
      // Both exist, no history. Same size and mtime, or identical bytes: in sync.
      // Anything else could be unsynced edits on either side: ask, never overwrite.
      const sameSize = local!.size === remote!.size;
      if ((sameSize && mtimesEqual(localMtime!, remoteMtime!)) || sameContent === true) {
        return { ...base, type: 'unchanged', size: local!.size, reason: 'identical on both sides (no prior sync)', untracked: true };
      }
      if (sameSize && sameContent === undefined) {
        return { ...base, type: 'unchanged', size: local!.size, reason: 'skipped: could not compare contents, will retry next sync' };
      }
      if (sameContent === 'too-large') {
        return { ...base, type: 'conflict', size: local!.size, reason: 'on both sides with different timestamps, too large to compare, no sync history' };
      }
      return { ...base, type: 'conflict', size: local!.size, reason: 'different versions on both sides and no sync history' };
    }

    const localChanged = local ? !mtimesEqual(local.mtime, metadata.localMtime) : false;
    const remoteChanged = remote ? !mtimesEqual(remoteMtime!, metadata.remoteMtime) : false;

    if (!local && remote) {
      if (remoteChanged) {
        return { ...base, type: 'download', size: remote.size, reason: 'deleted here, but changed on another device: restoring' };
      }
      return { ...base, type: 'delete_remote', reason: 'deleted locally' };
    }

    if (local && !remote) {
      if (localChanged) {
        return { ...base, type: 'upload', size: local.size, reason: 'deleted on another device, but edited here: re-uploading' };
      }
      return { ...base, type: 'delete_local', reason: 'deleted on another device (moved to .trash)' };
    }

    // Both exist: three-way comparison.
    if (localChanged && remoteChanged) {
      return { ...base, type: 'conflict', size: local!.size, reason: 'both local and remote changed since last sync' };
    }
    if (localChanged) {
      return { ...base, type: 'upload', size: local!.size, reason: 'local file newer' };
    }
    if (remoteChanged) {
      return { ...base, type: 'download', size: remote!.size, reason: 'remote file newer' };
    }
    return { ...base, type: 'unchanged', size: local!.size, reason: 'no changes since last sync' };
  }
}
