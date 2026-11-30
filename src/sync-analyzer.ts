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
 *
 * Files are identified by their canonical (NFC) path, see path-names.ts. Each
 * action also carries the exact on-disk name and bucket key to act on.
 */

import type { Vault } from 'obsidian';
import type { FileTransferManager } from './file-transfer';
import type { SyncMetadataManager } from './sync-metadata';
import type { ExclusionEngine } from './exclusion';
import type { FileMetadata, RemoteListing, SyncState, SyncPlan, SyncAction } from './sync-types';
import { withRetry } from './error-handler';
import { logger } from './logger';
import { canonicalPath, icloudPlaceholderPath, FolderNames } from './path-names';
import { trashOriginalPath } from './restore-trash';

// Tolerance for mtime comparison (filesystem rounding)
export const MTIME_TOLERANCE_MS = 1000;

// QStorage's LastModified has whole-second precision: measured 2026-11-30,
// re-uploading identical bytes with new metadata within the same second left
// the listing unchanged. Only remember a listing once the object has been
// stable for longer than that, so a same-second rewrite cannot hide behind it.
export const LISTING_SETTLE_MS = 10_000;

// Metadata backup written by v1.0. No longer used, but old objects may exist.
export const LEGACY_METADATA_KEY = '.sync-metadata.json';

// Written and deleted by Test Connection; never sync it if a delete failed.
export const WRITE_TEST_KEY = '.qstorage-sync-write-test';

interface LocalFileInfo {
  path: string;   // exact name on disk
  mtime: number;
  size: number;
}

interface RemoteFileInfo {
  key: string;    // exact key in the bucket, relative to the prefix
  lastModified: Date;
  etag?: string;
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

export type AnalysisProgress =
  | { stage: 'local' | 'remote' | 'contents' | 'plan' | 'recovery' | 'finish' }
  | { stage: 'timestamps'; done: number; total: number };

export class SyncAnalysisStopped extends Error {}

/**
 * How long a missing trash copy still means "not deleted by Aitta". Trash
 * cleanup removes copies and deletion records after 30 days; a device that
 * last looked at the vault longer ago than this cannot tell a pruned record
 * from no record. The margin absorbs a pruning device's clock running fast.
 */
export const TRASH_RECORD_TRUST_MS = 20 * 24 * 60 * 60 * 1000;

/** Why a file this device synced is no longer in QStorage. */
type Disappearance = 'deleted' | 'lost' | 'unknown' | 'untrusted';

/**
 * A folder read from disk whose contents are unknown. `missing`: the whole
 * synced hidden folder is absent, which protects only files with sync history
 * (new remote files may still download into it).
 */
interface UnlistedFolder {
  folder: string;
  reason: string;
  missing?: boolean;
}

export class SyncAnalyzer {
  constructor(
    private vault: Vault,
    private transferManager: FileTransferManager,
    private metadataManager: SyncMetadataManager,
    private exclusionEngine: ExclusionEngine,
    private compareCache: ContentCompareCache = new Map(),
    private shouldStop: () => boolean = () => false,
    /**
     * Whether every Aitta deletion since this device last checked the vault
     * left a trash copy, so a file missing without one was lost by QStorage.
     */
    private trustTrashRecords = false,
  ) {}

  readonly inventory = new Map<string, string>();
  /** Listing fingerprints confirmed by this analysis, keyed by canonical path. */
  readonly confirmedListings = new Map<string, RemoteListing>();
  /** Tracked files found missing remotely that must not later count as lost (see FileMetadata). */
  readonly deletionsSeen = new Set<string>();
  /** Files marked in deletionsSeen that are back in QStorage: forget the mark. */
  readonly deletionsUndone = new Set<string>();

  async analyze(
    awaitingIndex = new Map<string, string>(),
    onProgress?: (progress: AnalysisProgress) => void,
    scope?: ReadonlySet<string>,
    previousInventory?: ReadonlyMap<string, string>,
  ): Promise<SyncPlan> {
    this.checkRunning();
    onProgress?.({ stage: 'local' });
    const {
      files: localFiles, unreadable: localUnreadable, duplicates: localDuplicates, folders, unlistedFolders,
    } = await this.gatherLocalFiles();
    this.checkRunning();
    onProgress?.({ stage: 'remote' });
    const { files: remoteFiles, duplicates: remoteDuplicates, trash } = await this.gatherRemoteFiles();
    this.checkRunning();
    const syncState = this.metadataManager.getState();
    const duplicateNames = new Set([...localDuplicates, ...remoteDuplicates]);

    const allPaths = new Set<string>([
      ...localFiles.keys(),
      ...remoteFiles.keys(),
      ...Object.keys(syncState.files).filter(p => !this.exclusionEngine.isExcluded(p)),
      ...localUnreadable.keys(),
      ...duplicateNames,
    ]);
    // A folder that could not be listed hides what is in it: its files are
    // unknown, never missing. A synced hidden folder missing as a whole is
    // more likely renamed or unreadable than emptied on purpose, so its
    // tracked files are not turned into deletions either.
    for (const path of allPaths) {
      if (localFiles.has(path)) continue;
      const unlisted = unlistedFolders.find(f => path.startsWith(`${f.folder}/`));
      if (unlisted && (!unlisted.missing || syncState.files[path])) localUnreadable.set(path, unlisted.reason);
    }

    // Keep the full name inventory for alias detection. Only fetch object metadata
    // for reviewed paths or entries whose inexpensive inventory evidence changed.
    for (const path of allPaths) {
      const local = localFiles.get(path);
      const remote = remoteFiles.get(path);
      const signature = JSON.stringify([local?.path, local?.mtime, local?.size, remote?.key,
        remote?.lastModified.getTime(), remote?.size, remote?.etag, localUnreadable.has(path), duplicateNames.has(path)]);
      this.inventory.set(path, signature);
      if (scope && !scope.has(path) && (!previousInventory || previousInventory.get(path) === signature)) allPaths.delete(path);
    }

    // Remote mtime is needed whenever there is something to compare it with.
    const pathsNeedingRemoteMtime = new Set([...allPaths].filter(
      p => remoteFiles.has(p) && (localFiles.has(p) || syncState.files[p] !== undefined)
        && !duplicateNames.has(p) && !localUnreadable.has(p)
    ));
    const remoteMtimes = await this.getRemoteMtimes(pathsNeedingRemoteMtime, remoteFiles, localFiles, syncState.files, onProgress);
    this.checkRunning();

    // After an interrupted sync, both versions can match even though both
    // timestamps differ from the last saved state.
    const contentChecks = [...allPaths].filter(p => {
      const local = localFiles.get(p), remote = remoteFiles.get(p), r = remoteMtimes.get(p);
      if (!local || !remote || r === undefined || local.size !== remote.size || duplicateNames.has(p)) return false;
      const previous = syncState.files[p];
      if (!previous || previous.configSyncPaused) return true;
      return previous.pendingRestoreMtime === undefined
        && !mtimesEqual(local.mtime, previous.localMtime) && !mtimesEqual(r, previous.remoteMtime);
    });
    if (contentChecks.length) onProgress?.({ stage: 'contents' });
    const sameContent = await this.compareContents(contentChecks, localFiles, remoteFiles, remoteMtimes);
    this.checkRunning();

    onProgress?.({ stage: 'plan' });
    const plan: SyncPlan = {
      uploads: [],
      downloads: [],
      deletions: [],
      localDeletions: [],
      conflicts: [],
      unchanged: [],
      staleMetadata: [],
      unreadable: [],
      unreadableReasons: {},
      duplicateNames: [],
      excludedCount: 0,
      localFileCount: localFiles.size,
      remoteFileCount: remoteFiles.size,
      trackedFileCount: Object.entries(syncState.files)
        .filter(([path, history]) => !history.configSyncPaused && !this.exclusionEngine.isExcluded(path)).length,
      massDeletion: false,
    };
    const leaveAlone = (path: string, reason: string) => {
      plan.unreadable.push(path);
      plan.unreadableReasons[path] = reason;
    };

    for (const path of allPaths) {
      this.checkRunning();
      // Two names that differ only in Unicode form: acting on either could
      // overwrite or delete the other. Leave both alone until one is renamed.
      if (duplicateNames.has(path)) {
        logger.warn(`"${path}" exists twice with different Unicode forms of the same name; skipped. Rename one of them.`);
        plan.duplicateNames.push(path);
        leaveAlone(path, 'this name exists twice in different Unicode forms; rename one of them');
        continue;
      }
      // A file that could not be stat'ed is not "missing": never turn it into a deletion.
      const localProblem = localUnreadable.get(path);
      if (localProblem !== undefined) {
        leaveAlone(path, localProblem);
        continue;
      }

      const local = localFiles.get(path) ?? null;
      const remote = remoteFiles.get(path) ?? null;
      const history = syncState.files[path];
      // A pause breaks the comparison baseline. Keep the record for the on-disk
      // existence check in case Obsidian's index omits this file.
      const metadata = history?.configSyncPaused ? undefined : history;
      if (remote && metadata?.remoteDeletionSeenAt !== undefined) this.deletionsUndone.add(path);

      // Obsidian may still be indexing a file moved out of staging. Check the
      // filesystem before using absence from the index as evidence of deletion.
      if (local) awaitingIndex.delete(path);
      if (!local && (history || awaitingIndex.has(path))) {
        const indexedPath = awaitingIndex.get(path) ?? folders.resolveNewFile(path);
        try {
          if (await this.vault.adapter.exists(indexedPath)) {
            leaveAlone(path, 'on this device, but Obsidian has not listed it yet; tried again next sync');
            continue;
          }
          awaitingIndex.delete(path);
        } catch {
          leaveAlone(path, 'could not read this file on this device; tried again next sync');
          continue;
        }
      }

      if (!local && !remote) {
        plan.staleMetadata.push(path);
        continue;
      }

      let remoteMtime: number | null = null;
      if (remote) {
        const known = remoteMtimes.get(path);
        if (known === undefined && pathsNeedingRemoteMtime.has(path)) {
          // Could not read the remote mtime: never guess, leave the file alone.
          leaveAlone(path, 'QStorage did not answer when Aitta checked this file; tried again next sync');
          continue;
        }
        remoteMtime = known ?? remote.lastModified.getTime();
      }

      let action = this.classifyFile(path, local, remote, remoteMtime, metadata, sameContent.get(path));
      if (action.type === 'delete_local' && local && metadata && metadata.remoteDeletionSeenAt === undefined) {
        const cause = await this.remoteDisappearance(path, metadata, trash.get(path) ?? []);
        if (cause === 'unknown') {
          leaveAlone(path, 'missing from QStorage, and Aitta could not check its trash copy; tried again next sync');
          continue;
        }
        // Once a deletion, always a deletion: its record expires after 30
        // days, while the user may keep the local copy for longer.
        if (cause === 'deleted' || cause === 'untrusted') this.deletionsSeen.add(path);
        if (cause === 'deleted') {
          action.reason = 'deleted on another device (a copy is in the QStorage trash)';
        } else if (cause === 'lost') {
          // QStorage dropped it: no Aitta device deleted it. This copy is the
          // version last synced, so put it back as it was.
          logger.warn(`${path} disappeared from QStorage without a deletion record; re-uploading this device's copy.`);
          action = {
            path, type: 'upload', localMtime: local.mtime, remoteMtime: null, size: local.size,
            reason: 'lost by QStorage (missing, never deleted): re-uploading',
            restoreRemoteMtime: metadata.remoteMtime,
          };
        }
      }
      action.localPath = local ? local.path : folders.resolveNewFile(path);
      action.remotePath = remote ? remote.key : path;
      if (action.type === 'unchanged' && action.reason.startsWith('skipped:')) {
        leaveAlone(path, action.reason.slice('skipped:'.length).trim());
        continue;
      }
      // iOS: an iCloud file that is not downloaded is a hidden ".name.icloud"
      // placeholder, invisible to Obsidian. It is not a deletion, and writing
      // the file next to its placeholder would make iCloud create a duplicate.
      if (!local && (action.type === 'delete_remote' || action.type === 'download')
        && await this.isCloudPlaceholder(action.localPath)) {
        logger.warn(`${path} is not downloaded from iCloud yet; left alone.`);
        leaveAlone(path, 'not downloaded from iCloud yet; open it in the Files app, then sync again');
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
    // Re-uploading lost files is safe, but many at once more likely means
    // someone emptied the bucket or prefix on purpose.
    plan.massLoss = isMassDeletion(
      plan.uploads.filter(action => action.restoreRemoteMtime !== undefined).length,
      plan.trackedFileCount,
      plan.localFileCount,
      plan.remoteFileCount
    );

    return plan;
  }

  private checkRunning(): void {
    if (this.shouldStop()) throw new SyncAnalysisStopped();
  }

  private async isCloudPlaceholder(localPath: string): Promise<boolean> {
    try {
      return await this.vault.adapter.exists(icloudPlaceholderPath(localPath));
    } catch {
      return false;
    }
  }

  /**
   * Local files keyed by canonical path, with the reason for each one that
   * could not be read. Obsidian's index never lists hidden files, so the config
   * folder and the extra hidden folders are listed straight from disk.
   */
  private async gatherLocalFiles(): Promise<{
    files: Map<string, LocalFileInfo>;
    unreadable: Map<string, string>;
    duplicates: Set<string>;
    folders: FolderNames;
    unlistedFolders: UnlistedFolder[];
  }> {
    const files = new Map<string, LocalFileInfo>();
    const unreadable = new Map<string, string>();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    const folders = new FolderNames();
    // Exact on-disk names; a Set because a non-hidden config folder is both indexed and walked.
    const paths = new Set(this.vault.getFiles().map(file => file.path));
    const unlistedFolders: UnlistedFolder[] = [];
    for (const root of this.exclusionEngine.diskRoots()) {
      this.checkRunning();
      await this.listFromDisk(root, paths, unlistedFolders);
    }
    for (const path of paths) {
      this.checkRunning();
      if (this.exclusionEngine.isExcluded(path)) continue;
      folders.addFile(path);
      const canonical = canonicalPath(path);
      if (seen.has(canonical)) {
        duplicates.add(canonical);
        continue;
      }
      seen.add(canonical);
      let stat = null;
      try {
        stat = await this.vault.adapter.stat(path);
      } catch (error) {
        logger.warn(`Could not stat ${path}:`, error);
      }
      if (!stat || stat.type !== 'file') {
        unreadable.set(canonical, 'could not read this file on this device; tried again next sync');
        continue;
      }
      files.set(canonical, { path, mtime: stat.mtime, size: stat.size });
    }
    for (const canonical of duplicates) {
      files.delete(canonical);
      unreadable.delete(canonical);
    }
    return { files, unreadable, duplicates, folders, unlistedFolders };
  }

  /**
   * Add every file under `root` on disk to `paths`. A folder that cannot be
   * listed is recorded so its files count as unknown, never as deleted.
   */
  private async listFromDisk(root: string, paths: Set<string>, unlisted: UnlistedFolder[]): Promise<void> {
    const adapter = this.vault.adapter;
    const folder = canonicalPath(root);
    const cannotList = (name: string) => `could not list the folder ${name} on this device; tried again next sync`;
    // The setting is stored in NFC; on Android or Windows the folder can be
    // spelled in NFD on disk.
    let onDisk: string | undefined;
    try {
      for (const name of new Set([root, folder, root.normalize('NFD')])) {
        if (await adapter.exists(name)) {
          onDisk = name;
          break;
        }
      }
    } catch (error) {
      logger.warn(`Could not check ${root}:`, error);
      unlisted.push({ folder, reason: cannotList(root) });
      return;
    }
    if (onDisk === undefined) {
      unlisted.push({
        folder, missing: true,
        reason: `the folder ${root} is not on this device, so Aitta does not treat its files as deleted. `
          + (folder === canonicalPath(this.vault.configDir)
            ? 'Reopen the vault in Obsidian, then sync again'
            : 'Restore the folder, or remove it from Also sync these hidden folders'),
      });
      return;
    }
    const queue = [onDisk];
    while (queue.length) {
      this.checkRunning();
      const current = queue.pop()!;
      let listing;
      try {
        listing = await adapter.list(current);
      } catch (error) {
        logger.warn(`Could not list ${current}:`, error);
        unlisted.push({ folder: canonicalPath(current), reason: cannotList(current) });
        continue;
      }
      for (const file of listing.files) paths.add(file);
      for (const child of listing.folders) {
        if (!this.exclusionEngine.skipsFolder(child)) queue.push(child);
      }
    }
  }

  /** For each path, whether local and remote bytes are identical (absent = could not compare). */
  private async compareContents(
    paths: string[],
    localFiles: Map<string, LocalFileInfo>,
    remoteFiles: Map<string, RemoteFileInfo>,
    remoteMtimes: Map<string, number>
  ): Promise<Map<string, ContentMatch>> {
    const result = new Map<string, ContentMatch>();
    const tasks = paths.map(path => async () => {
      if (this.shouldStop()) return;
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
        const localBytes = new Uint8Array(await this.vault.adapter.readBinary(local.path));
        const remoteKey = remoteFiles.get(path)!.key;
        const { content } = await withRetry(() => this.transferManager.downloadFile(remoteKey));
        const remoteBytes = new Uint8Array(content);
        const same = localBytes.length === remoteBytes.length && localBytes.every((b, i) => b === remoteBytes[i]);
        this.compareCache.set(key, same);
        result.set(path, same);
      } catch (error) {
        logger.warn(`Could not compare ${path}:`, error);
      }
    });
    await this.transferManager.executeWithConcurrency(tasks, this.transferManager.downloadConcurrency);
    return result;
  }

  /**
   * Tell a deletion by another Aitta device from a QStorage loss. Aitta copies
   * a file to `.trash/` before deleting it remotely, so a deletion leaves a
   * trash copy of the version this device synced, or of a later one.
   */
  private async remoteDisappearance(path: string, metadata: FileMetadata, trashKeys: string[]): Promise<Disappearance> {
    if (!this.trustTrashRecords) return 'untrusted';
    // Newest deletion first: new trash keys start with the deletion time.
    for (const key of [...trashKeys].sort().reverse()) {
      this.checkRunning();
      let copy;
      try {
        copy = await withRetry(() => this.transferManager.headFile(key));
      } catch (error) {
        logger.warn(`Could not check the QStorage trash copy of ${path}:`, error);
        return 'unknown';
      }
      // An older copy is from an earlier deletion of a file with this name.
      if (copy && copy.remoteMtime >= metadata.remoteMtime - MTIME_TOLERANCE_MS) return 'deleted';
    }
    return 'lost';
  }

  /** Remote objects keyed by canonical path, and trash keys keyed by the canonical path they were deleted from. */
  private async gatherRemoteFiles(): Promise<{
    files: Map<string, RemoteFileInfo>;
    duplicates: Set<string>;
    trash: Map<string, string[]>;
  }> {
    const remoteFiles = new Map<string, RemoteFileInfo>();
    const duplicates = new Set<string>();
    const trash = new Map<string, string[]>();
    const files = await withRetry(() => this.transferManager.listRemoteFiles(undefined, this.shouldStop));
    for (const file of files) {
      const key = file.key;
      const deletedFrom = trashOriginalPath(key);
      if (deletedFrom !== undefined) {
        const original = canonicalPath(deletedFrom);
        trash.set(original, [...(trash.get(original) ?? []), key]);
        continue;
      }
      // Skip folder markers (created by some S3 consoles) and the legacy backup.
      if (key === '' || key.endsWith('/') || key === LEGACY_METADATA_KEY || key === WRITE_TEST_KEY) continue;
      if (this.exclusionEngine.isExcluded(key)) continue;
      const canonical = canonicalPath(key);
      if (remoteFiles.has(canonical) || duplicates.has(canonical)) {
        duplicates.add(canonical);
        remoteFiles.delete(canonical);
        continue;
      }
      remoteFiles.set(canonical, file);
    }
    return { files: remoteFiles, duplicates, trash };
  }

  private async getRemoteMtimes(
    paths: ReadonlySet<string>,
    remoteFiles: Map<string, RemoteFileInfo>,
    localFiles: Map<string, LocalFileInfo>,
    tracked: SyncState['files'],
    onProgress?: (progress: AnalysisProgress) => void,
  ): Promise<Map<string, number>> {
    const mtimes = new Map<string, number>();
    const needsHead: string[] = [];
    // A file unchanged on this device since its last sync, with no pending
    // restore. Only such a file may reuse or record a listing fingerprint, so
    // a reused mtime can only ever confirm "unchanged". Uploads, deletions,
    // conflicts and first syncs always use a fresh HeadObject.
    const unchangedHere = (path: string) => {
      const local = localFiles.get(path), history = tracked[path];
      return Boolean(local && history && !history.configSyncPaused && history.pendingRestoreMtime === undefined
        && local.mtime === history.localMtime && local.size === history.size);
    };
    for (const path of paths) {
      const file = remoteFiles.get(path)!;
      const listing = tracked[path]?.remoteListing;
      // Same ETag, size and LastModified as when HeadObject confirmed the
      // mtime: the same object, so the same mtime. A rewrite with different
      // bytes changes the ETag; a later rewrite changes LastModified.
      if (listing && unchangedHere(path) && listing.mtime === tracked[path].remoteMtime
        && typeof listing.etag === 'string' && listing.etag !== '' && file.etag === listing.etag
        && file.size === listing.size && file.lastModified.getTime() === listing.lastModified) {
        mtimes.set(path, listing.mtime);
      } else {
        needsHead.push(path);
      }
    }

    const total = needsHead.length;
    let done = 0;
    if (total) onProgress?.({ stage: 'timestamps', done, total });
    const now = Date.now();
    const tasks = needsHead.map(path => async () => {
      if (this.shouldStop()) return;
      const file = remoteFiles.get(path)!;
      try {
        const result = await withRetry(() => this.transferManager.headFile(file.key));
        if (!result) return;
        mtimes.set(path, result.remoteMtime);
        const listedAt = file.lastModified.getTime();
        const headAt = result.lastModified?.getTime();
        // Remember the listing only if HEAD saw the same version LIST did
        // (HTTP Last-Modified can have second precision even if LIST has
        // milliseconds), it still carries the synced mtime, and it has settled.
        if (file.etag && file.etag === result.etag
          && file.size === result.size && listedAt > 0 && listedAt <= now - LISTING_SETTLE_MS
          && (headAt === listedAt || headAt === Math.floor(listedAt / 1000) * 1000)
          && unchangedHere(path) && result.remoteMtime === tracked[path].remoteMtime) {
          this.confirmedListings.set(path, {
            etag: file.etag, size: file.size, lastModified: listedAt, mtime: result.remoteMtime,
          });
        }
      } catch (error) {
        logger.warn(`Failed to get remote mtime for ${path}:`, error);
      } finally {
        onProgress?.({ stage: 'timestamps', done: ++done, total });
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
    const pendingRestore = metadata?.pendingRestoreMtime !== undefined;
    if (pendingRestore && local && remote) {
      return { ...base, type: 'conflict', size: local.size, reason: 'remote file appeared before the restore was synced' };
    }
    if (!metadata || pendingRestore) {
      if (local && !remote) {
        return { ...base, type: 'upload', size: local.size, reason: 'new local file' };
      }
      if (!local && remote) {
        return { ...base, type: 'download', size: remote.size, reason: 'new remote file' };
      }
      // Both exist, no history. Only matching bytes establish a shared version.
      // Anything else could be unsynced edits on either side: ask, never overwrite.
      const sameSize = local!.size === remote!.size;
      if (sameContent === true) {
        return { ...base, type: 'unchanged', size: local!.size, reason: 'identical on both sides (no prior sync)', untracked: true };
      }
      if (sameSize && sameContent === undefined) {
        return { ...base, type: 'unchanged', size: local!.size, reason: 'skipped: could not compare contents, will retry next sync' };
      }
      if (sameContent === 'too-large') {
        return { ...base, type: 'conflict', size: local!.size, reason: 'on both sides and too large to compare, no sync history' };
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
      return { ...base, type: 'delete_local', reason: 'missing from QStorage since the last sync' };
    }

    // Both exist: three-way comparison.
    if (localChanged && remoteChanged) {
      if (sameContent === true) {
        return { ...base, type: 'unchanged', size: local!.size, reason: 'identical changes on both sides', untracked: true };
      }
      return { ...base, type: 'conflict', size: local!.size, reason: 'both local and remote changed since last sync' };
    }
    if (localChanged) {
      return { ...base, type: 'upload', size: local!.size, reason: 'local file newer' };
    }
    if (remoteChanged) {
      // Aitta only ever replaces a version with a later mtime. An older one
      // means QStorage went back to a previous version (for example a copy
      // re-uploaded after a loss): downloading it would discard this version.
      if (remoteMtime! < metadata.remoteMtime - MTIME_TOLERANCE_MS) {
        return { ...base, type: 'conflict', size: local!.size, reason: 'QStorage has an older version than the one last synced here' };
      }
      return { ...base, type: 'download', size: remote!.size, reason: 'remote file newer' };
    }
    return { ...base, type: 'unchanged', size: local!.size, reason: 'no changes since last sync' };
  }
}
