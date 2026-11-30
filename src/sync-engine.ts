/**
 * Sync Engine
 *
 * Orchestrates the sync flow:
 * 1. Analysis: compare local vs remote vs metadata (SyncAnalyzer)
 * 2. Execution: upload/download/delete with a concurrency limit, re-checking
 *    each file right before acting so a stale plan never clobbers new edits
 * 3. Metadata: record each file's real post-sync state, then save locally
 *
 * Only one analysis or execution runs at a time (runExclusive), so manual and
 * automatic syncs cannot interleave on the same metadata.
 */

import { TFile } from 'obsidian';
import type { S3Client } from '@aws-sdk/client-s3';
import type AittaPlugin from './main';
import type { RemoteTrashRetention } from './settings';
import { createQStorageClient, normalizeBucketPrefix, type QStorageCredentials } from './qstorage-client';
import { FileTransferManager, type UploadReceipt } from './file-transfer';
import { SyncMetadataManager } from './sync-metadata';
import { ExclusionEngine } from './exclusion';
import { SyncAnalyzer, SyncAnalysisStopped, mtimesEqual, LEGACY_METADATA_KEY, MTIME_TOLERANCE_MS, type ContentCompareCache } from './sync-analyzer';
import type { AnalysisProgress } from './sync-analyzer';
import type { SyncAction, SyncPlan, SyncResult, ConflictResolution, RemoteListing } from './sync-types';
import { hasNewerConflictVersion } from './sync-types';
import { withRetry, classifyS3Error, retryDefaults, S3ErrorType } from './error-handler';
import { logger } from './logger';
import { canonicalPath } from './path-names';
import { localTrashOption } from './local-deletion';
import { DownloadWriter, DOWNLOAD_STAGING_DIR } from './download-write';
import {
  inspectRestorePath, isRecoverablePath, parseTrashCopy, suggestRestorePath, TRASH_PATH,
  type RestoreResult, type TrashCopy,
} from './restore-trash';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_BATCH_UPLOAD_VERIFICATION = 16;
const MAX_MISSING_UPLOAD_RETRIES = 3;
const UNVERIFIED_UPLOAD = 'QStorage could not confirm the new upload. The local file was kept for the next sync.';

type ProgressCallback = (current: string, done: number, total: number) => void;
type ApplyPhase =
  | { stage: 'verify' | 'finish' }
  | { stage: 'retry'; count: number; attempt: number; maxAttempts: number };

export type PreviewProgress =
  | { stage: 'recheck'; progress: AnalysisProgress }
  | { stage: 'apply'; path: string; done: number; total: number }
  | ApplyPhase;

type UploadMetadata = UploadReceipt & { localMtime: number; remoteMtime: number; size: number };
type UploadVerification = Omit<UploadMetadata, 'localMtime'>;

export interface PreviewDeletionPolicy {
  remoteTrashRetention: RemoteTrashRetention;
  localTrashOption: unknown;
}

export type AutoSyncOutcome =
  | { kind: 'paused'; result?: SyncResult }
  | { kind: 'nothing'; unreadable: string[] }
  | { kind: 'synced'; result: SyncResult }
  | { kind: 'conflicts'; count: number; fullyChecked: boolean }
  | { kind: 'mass-deletion'; count: number; fullyChecked: boolean }
  | { kind: 'remote-missing'; count: number; fullyChecked: boolean };

export interface ConflictResult {
  uploaded: number;
  downloaded: number;
  conflictCopies: number;
  skipped: Array<{ path: string; reason: string }>;
  errors: Array<{ path: string; error: string }>;
}

export interface MigrationResult {
  copied: number;
  failed: Array<{ key: string; error: string }>;
}

/** Thrown inside a task when a file changed after analysis; reported as skipped, not as an error. */
class ChangedSinceAnalysis extends Error {}

const RETRY = (label: string, path: string) => ({
  maxRetries: 3,
  baseDelay: retryDefaults.baseDelay,
  onRetry: (attempt: number, err: any) => {
    logger.warn(`Retry ${attempt}/3 for ${label} ${path}:`, err?.message);
  },
});

/** Exact on-disk name and bucket key for an action (see path-names.ts). */
const localPathOf = (a: { path: string; localPath?: string }) => a.localPath ?? a.path;
const remotePathOf = (a: { path: string; remotePath?: string }) => a.remotePath ?? a.path;

export class SyncEngine {
  private client: S3Client | null = null;
  private transferManager: FileTransferManager | null = null;
  private metadataManager: SyncMetadataManager | null = null;
  private exclusionEngine: ExclusionEngine | null = null;
  private downloadWriter!: DownloadWriter;
  private bucketName = '';
  private prefix = '';

  private inventories = new WeakMap<SyncPlan, ReadonlyMap<string, string>>();
  private compareCache: ContentCompareCache = new Map();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private stopping = false;

  constructor(
    private plugin: AittaPlugin,
    private createClient: (credentials: QStorageCredentials) => S3Client = createQStorageClient
  ) {}

  /**
   * Create the S3 client and components and load local sync state.
   * Does no network I/O, so it is safe to await during plugin load.
   */
  async initialize(): Promise<void> {
    const settings = this.plugin.settings;
    this.bucketName = settings.bucketName.trim();
    this.prefix = normalizeBucketPrefix(settings.bucketPrefix);

    this.client = this.createClient({
      accessKeyId: settings.accessKeyId.trim(),
      secretAccessKey: settings.secretAccessKey.trim(),
    });
    const getClient = () => {
      if (!this.client) throw new Error('S3 client not initialized');
      return this.client;
    };

    this.transferManager = new FileTransferManager(getClient, this.bucketName, this.prefix);

    const userPatterns = settings.excludePatterns
      ? settings.excludePatterns.split('\n').map(p => p.trim()).filter(p => p !== '')
      : [];
    const pluginDir = this.plugin.manifest?.dir
      ?? `${this.plugin.app.vault.configDir}/plugins/${this.plugin.manifest?.id ?? 'aitta-sync'}`;
    const staging = `${pluginDir}/${DOWNLOAD_STAGING_DIR}`;
    this.exclusionEngine = new ExclusionEngine({ userPatterns }, staging, pluginDir, this.plugin.app.vault.configDir);
    this.downloadWriter = new DownloadWriter(this.adapter, staging);

    this.metadataManager = new SyncMetadataManager(this.plugin, () => `${this.bucketName}/${this.prefix}`);
    await this.metadataManager.initialize();
  }

  /** The normalized prefix this engine syncs with. */
  getPrefix(): string {
    return this.prefix;
  }

  getTarget(): { bucket: string; prefix: string } {
    return { bucket: this.bucketName, prefix: this.prefix };
  }

  isBusy(): boolean {
    return this.busy;
  }

  /** Run fn after every previously queued operation has finished. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      if (this.stopping) throw new Error('Aitta is stopping');
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  analyze(onProgress?: (progress: AnalysisProgress) => void, scope?: ReadonlySet<string>): Promise<SyncPlan> {
    return this.runExclusive(async () => {
      const plan = await this.analyzeUnlocked({ onProgress, scope });
      // Removal approval needs the full deletion count and confirmation UI.
      if (scope && (plan.deletions.length || plan.localDeletions.length)) return this.analyzeUnlocked({ onProgress });
      return plan;
    });
  }

  listTrashCopies(): Promise<TrashCopy[]> {
    return this.runExclusive(async () => {
      const prefix = this.prefix + TRASH_PATH;
      const objects = await withRetry(() => this.requireTransfer().listRemoteFilesRaw(prefix));
      const copies: TrashCopy[] = [];
      for (const object of objects) {
        if (!object.key.startsWith(prefix)) continue;
        const copy = parseTrashCopy(object.key.slice(this.prefix.length), object.lastModified, object.etag);
        if (copy) copies.push(copy);
      }
      return copies.sort((a, b) =>
        (b.deletedAt?.getTime() ?? 0) - (a.deletedAt?.getTime() ?? 0) || a.key.localeCompare(b.key));
    });
  }

  restoreTrashCopy(copy: TrashCopy, destination = copy.originalPath): Promise<RestoreResult> {
    return this.runExclusive(async () => {
      const source = parseTrashCopy(copy.key);
      const path = canonicalPath(destination);
      if (!source || source.originalPath !== copy.originalPath || !isRecoverablePath(path)) {
        throw new Error('This recovery path is invalid.');
      }
      if (this.exclusionEngine?.isExcluded(path)) {
        throw new Error('This destination is excluded from sync. Check your exclusion patterns.');
      }

      const vault = this.plugin.app.vault;
      const transfer = this.requireTransfer();
      let download: Awaited<ReturnType<FileTransferManager['downloadFile']>>;
      try {
        download = await withRetry(() => transfer.downloadFile(source.key), RETRY('restore', source.key));
      } catch (error) {
        if (classifyS3Error(error).type === S3ErrorType.NOT_FOUND) return { kind: 'missing' };
        throw error;
      }
      // Older plugins reused the same key for every deletion of a file.
      // GET returns an HTTP date, which can have lower precision than the listing.
      const changed = copy.etag && download.etag ? copy.etag !== download.etag
        : copy.lastModified && download.lastModified &&
          Math.floor(copy.lastModified.getTime() / 1000) !== Math.floor(download.lastModified.getTime() / 1000);
      if (changed) {
        return { kind: 'changed' };
      }

      const objects = (await withRetry(() => transfer.listRemoteFilesRaw(this.prefix)))
        .filter(object => object.key.startsWith(this.prefix));
      const remotePaths = objects.map(object => canonicalPath(object.key.slice(this.prefix.length)));
      const alternative = async (parentBlocked: boolean): Promise<RestoreResult> => ({
        kind: 'occupied',
        alternative: await suggestRestorePath(vault, remotePaths, path, parentBlocked),
      });
      const checked = await inspectRestorePath(vault, remotePaths, path);
      if (checked.kind !== 'available') return alternative(checked.kind === 'parent-blocked');

      // A device may still remember a version newer than the selected copy.
      // Include every retained version of the destination in the mtime floor.
      const metadata = this.requireMetadata();
      const prior = metadata.getFileMetadata(path);
      const relatedKeys = objects.flatMap(object => {
        const related = parseTrashCopy(object.key.slice(this.prefix.length));
        return related && related.key !== source.key && canonicalPath(related.originalPath) === path ? [related.key] : [];
      });
      const relatedMtimes = await transfer.executeWithConcurrency(relatedKeys.map(key => async () => {
        const head = await withRetry(() => transfer.headFile(key), RETRY('head', key));
        return head?.remoteMtime ?? 0;
      }));
      const historicalMtime = relatedMtimes.reduce((latest, mtime) => Math.max(latest, mtime),
        Math.max(prior?.localMtime ?? 0, prior?.remoteMtime ?? 0, download.remoteMtime));

      for (const folder of checked.missingFolders) {
        if (typeof vault.createFolder === 'function') await vault.createFolder(folder);
        else await this.adapter.mkdir(folder);
      }
      // Persist the upload intent before creating the payload. If file creation
      // fails, normal sync clears this intent when both sides are absent.
      const pendingRestoreMtime = historicalMtime + 2 * MTIME_TOLERANCE_MS;
      const state = metadata.getState();
      const revertIntent = () => {
        if (prior) state.files[path] = prior;
        else metadata.removeFileMetadata(path);
      };
      metadata.updateFileMetadata(path, { pendingRestoreMtime });
      try {
        await metadata.saveLocal(state);
      } catch (error) {
        revertIntent();
        throw error;
      }

      const final = await inspectRestorePath(vault, remotePaths, path);
      if (final.kind !== 'available') {
        revertIntent();
        await metadata.saveLocal(state);
        return alternative(final.kind === 'parent-blocked');
      }
      await vault.createBinary(final.actual, download.content);
      return { kind: 'restored', path };
    });
  }

  /** Execute a plan as-is (used by tests and callers that just analyzed). */
  executePlan(plan: SyncPlan, onProgress?: ProgressCallback): Promise<SyncResult> {
    return this.runExclusive(() => this.executePlanUnlocked(plan, onProgress));
  }

  /**
   * Auto-sync: analyze and execute in one locked step. Never executes a plan
   * with conflicts, unconfirmed remote removals or a suspicious number of
   * deletions; the caller pauses.
   */
  syncAuto(onProgress?: ProgressCallback, shouldStop?: () => boolean): Promise<AutoSyncOutcome> {
    return this.runExclusive(async () => {
      if (shouldStop?.()) return { kind: 'paused' };
      let plan: SyncPlan;
      try {
        plan = await this.analyzeUnlocked({ shouldStop });
      } catch (error) {
        if (error instanceof SyncAnalysisStopped) return { kind: 'paused' };
        throw error;
      }
      if (shouldStop?.()) return { kind: 'paused' };
      if (plan.conflicts.length > 0) {
        return { kind: 'conflicts', count: plan.conflicts.length, fullyChecked: plan.unreadable.length === 0 };
      }
      if (plan.massDeletion) {
        return { kind: 'mass-deletion', count: plan.deletions.length + plan.localDeletions.length, fullyChecked: plan.unreadable.length === 0 };
      }
      if (plan.localDeletions.length > 0) {
        return { kind: 'remote-missing', count: plan.localDeletions.length, fullyChecked: plan.unreadable.length === 0 };
      }
      const changes = plan.uploads.length + plan.downloads.length + plan.deletions.length
        + plan.staleMetadata.length;
      if (changes === 0) {
        await this.pruneRemoteTrashUnlocked();
        return { kind: 'nothing', unreadable: plan.unreadable };
      }
      const result = await this.executePlanUnlocked(plan, onProgress, undefined, shouldStop);
      return shouldStop?.() ? { kind: 'paused', result } : { kind: 'synced', result };
    });
  }

  /**
   * Manual sync: execute what the user saw in the preview, but only where it
   * is still true. Re-analyzes first; actions whose type changed since the
   * preview (or that the preview did not show) are skipped, not executed.
   */
  executePreviewed(
    previewed: SyncPlan,
    resolutions: ConflictResolution[] | null,
    onProgress?: (progress: PreviewProgress) => void,
    deletionPolicy?: PreviewDeletionPolicy,
    keepLocalCopies = false,
  ): Promise<{ result: SyncResult; conflictResult: ConflictResult | null; keptLocally: number }> {
    return this.runExclusive(async () => {
      const before = this.inventories.get(previewed);
      const scope = before && !previewed.deletions.length && !previewed.localDeletions.length
        ? new Set([...previewed.uploads, ...previewed.downloads, ...previewed.conflicts].map(action => action.path)
          .concat(previewed.unreadable, previewed.staleMetadata))
        : undefined;
      const fresh = await this.analyzeUnlocked({
        onProgress: progress => onProgress?.({ stage: 'recheck', progress }),
        scope,
        previousInventory: before,
      });
      const after = this.inventories.get(fresh);
      const sameVersion = (old: SyncAction, now: SyncAction) => old.type === now.type
        && old.localMtime === now.localMtime && old.remoteMtime === now.remoteMtime
        && localPathOf(old) === localPathOf(now) && remotePathOf(old) === remotePathOf(now)
        && (!before || before.get(old.path) === after?.get(now.path));
      const skipped: Array<{ path: string; reason: string }> = [];

      const freshByPath = new Map<string, SyncAction>();
      for (const list of [fresh.uploads, fresh.downloads, fresh.deletions, fresh.localDeletions, fresh.conflicts]) {
        for (const action of list) freshByPath.set(action.path, action);
      }
      const unreviewed = new Set(freshByPath.keys());
      const keep = (list: SyncAction[]): SyncAction[] => {
        const kept: SyncAction[] = [];
        for (const action of list) {
          unreviewed.delete(action.path);
          const now = freshByPath.get(action.path);
          if (now && sameVersion(action, now)) {
            kept.push(now);
          } else {
            skipped.push({ path: action.path, reason: 'changed after your review; review it again' });
          }
        }
        return kept;
      };

      const localDeletions = keep(previewed.localDeletions);
      const plan: SyncPlan = {
        ...fresh,
        uploads: keep(previewed.uploads),
        downloads: keep(previewed.downloads),
        deletions: keep(previewed.deletions),
        localDeletions: keepLocalCopies ? [] : localDeletions,
        conflicts: [],
      };
      if (fresh.massDeletion && !previewed.massDeletion) {
        for (const action of [...plan.deletions, ...plan.localDeletions]) {
          skipped.push({ path: action.path, reason: 'the new plan requires confirmation for many deletions' });
        }
        plan.deletions = [];
        plan.localDeletions = [];
      }

      const stillConflicting: ConflictResolution[] = [];
      for (const r of resolutions ?? []) {
        unreviewed.delete(r.path);
        const now = freshByPath.get(r.path);
        const original = previewed.conflicts.find(action => action.path === r.path);
        if (original && now && sameVersion(original, now)) {
          stillConflicting.push({ ...r, localPath: now.localPath, remotePath: now.remotePath });
        } else {
          skipped.push({ path: r.path, reason: 'conflict changed after your review; review it again' });
        }
      }

      for (const path of unreviewed) skipped.push({ path, reason: 'changed after your review; review it again' });

      const conflictCount = stillConflicting.length;
      const total = conflictCount + plan.uploads.length + plan.downloads.length
        + plan.deletions.length + plan.localDeletions.length;
      const reportFile = (path: string, done: number) => onProgress?.({ stage: 'apply', path, done, total });
      const conflictResult = resolutions?.length
        ? await this.executeConflictResolutionsUnlocked(stillConflicting, reportFile)
        : null;
      const result = await this.executePlanUnlocked(plan, (path, done) => reportFile(path, conflictCount + done),
        deletionPolicy, undefined, onProgress,
      );
      const changedConflicts = new Set(resolutions?.map(r => r.path));
      for (const item of skipped) {
        if (conflictResult && changedConflicts.has(item.path)) conflictResult.skipped.push(item);
        else result.skipped.push(item);
      }
      return { result, conflictResult, keptLocally: keepLocalCopies ? localDeletions.length : 0 };
    });
  }

  /**
   * Apply conflict choices directly. Resolutions without localPath/remotePath
   * act on `path` as is; the UI goes through executePreviewed, which fills
   * them in from a fresh analysis.
   */
  executeConflictResolutions(resolutions: ConflictResolution[], onProgress?: ProgressCallback): Promise<ConflictResult> {
    return this.runExclusive(() => this.executeConflictResolutionsUnlocked(resolutions, onProgress));
  }

  /** Force Full Sync (ADVN-02): forget sync history; the next analysis compares mtimes directly. */
  forceFullSync(): Promise<void> {
    return this.runExclusive(async () => {
      await this.requireMetadata().clearState();
    });
  }

  /**
   * Copy all objects from oldPrefix to this engine's prefix (ADVN-06).
   * Does not delete the old copies. Per-file failures are collected, not fatal.
   */
  migratePrefix(oldPrefix: string, onProgress?: ProgressCallback): Promise<MigrationResult> {
    return this.runExclusive(async () => {
      const transferManager = this.requireTransfer();
      const from = normalizeBucketPrefix(oldPrefix);
      const to = this.prefix;
      if (from === to) return { copied: 0, failed: [] };

      const files = (await withRetry(() => transferManager.listRemoteFilesRaw(from)))
        .filter(f => !f.key.endsWith('/') && f.key !== `${from}${LEGACY_METADATA_KEY}`);
      const total = files.length;
      let done = 0;
      const outcome: MigrationResult = { copied: 0, failed: [] };

      const tasks = files.map(file => async () => {
        const relativePath = file.key.slice(from.length);
        onProgress?.(relativePath, done, total);
        try {
          await withRetry(() => transferManager.copyObject(file.key, `${to}${relativePath}`), RETRY('copy', file.key));
          outcome.copied++;
        } catch (error: any) {
          outcome.failed.push({ key: file.key, error: classifyS3Error(error).message });
        }
        done++;
        onProgress?.(relativePath, done, total);
      });
      await transferManager.executeWithConcurrency(tasks, transferManager.downloadConcurrency);
      return outcome;
    });
  }

  destroy(): void {
    this.client = null;
    this.transferManager = null;
    this.metadataManager = null;
    this.exclusionEngine = null;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.queue;
    this.destroy();
  }

  // ---------------------------------------------------------------------------

  private requireTransfer(): FileTransferManager {
    if (!this.transferManager) throw new Error('SyncEngine not initialized');
    return this.transferManager;
  }

  private requireMetadata(): SyncMetadataManager {
    if (!this.metadataManager) throw new Error('SyncEngine not initialized');
    return this.metadataManager;
  }

  private async analyzeUnlocked({
    shouldStop, onProgress, scope, previousInventory,
  }: {
    shouldStop?: () => boolean;
    onProgress?: (progress: AnalysisProgress) => void;
    scope?: ReadonlySet<string>;
    previousInventory?: ReadonlyMap<string, string>;
  }): Promise<SyncPlan> {
    if (!this.exclusionEngine) throw new Error('SyncEngine not initialized');
    onProgress?.({ stage: 'recovery' });
    await this.downloadWriter.recover();
    const analyzer = new SyncAnalyzer(
      this.plugin.app.vault,
      this.requireTransfer(),
      this.requireMetadata(),
      this.exclusionEngine,
      this.compareCache,
      () => this.stopping || Boolean(shouldStop?.()),
    );
    let plan: SyncPlan;
    try {
      plan = await analyzer.analyze(this.downloadWriter.awaitingIndex, onProgress, scope, previousInventory);
    } finally {
      // Keep what was confirmed even if the analysis stopped or failed later:
      // each confirmation stands on its own and saves a request next time.
      await this.saveConfirmedListings(analyzer.confirmedListings);
    }
    this.inventories.set(plan, analyzer.inventory);
    onProgress?.({ stage: 'finish' });

    // Files identical on both sides without history (new device, Force Full
    // Sync, new prefix) are in sync right now. Record that, or a later deletion
    // of them would look like a new file and be undone.
    const adopt = plan.unchanged.filter(a => a.untracked && a.localMtime !== null && a.remoteMtime !== null);
    if (adopt.length > 0) {
      const metadataManager = this.requireMetadata();
      for (const action of adopt) {
        metadataManager.updateFileMetadata(action.path, {
          localMtime: action.localMtime!, remoteMtime: action.remoteMtime!,
          syncedAt: Date.now(), size: action.size ?? 0, hash: '',
        });
      }
      await metadataManager.saveLocal(metadataManager.getState());
      plan.trackedFileCount += adopt.length;
    }
    return plan;
  }

  private async saveConfirmedListings(listings: ReadonlyMap<string, RemoteListing>): Promise<void> {
    if (listings.size === 0) return;
    const metadataManager = this.requireMetadata();
    let changed = false;
    for (const [path, listing] of listings) {
      if (metadataManager.recordRemoteListing(path, listing)) changed = true;
    }
    if (!changed) return;
    try {
      await metadataManager.saveLocal(metadataManager.getState());
    } catch (error) {
      // Only an optimization is lost; the next analysis checks these files again.
      logger.warn('Could not save confirmed QStorage listings:', error);
    }
  }

  private get adapter() {
    return this.plugin.app.vault.adapter;
  }

  private async localMtime(path: string): Promise<number | null> {
    const stat = await this.adapter.stat(path);
    return stat && stat.type !== 'folder' ? stat.mtime : null;
  }

  private sameMtime(actual: number | null, expected: number | null): boolean {
    if (actual === null || expected === null) return actual === expected;
    return mtimesEqual(actual, expected);
  }

  /** Remote mtime right now, or null if the object is gone. */
  private async currentRemoteMtime(path: string): Promise<number | null> {
    const head = await withRetry(() => this.requireTransfer().headFile(path), RETRY('head', path));
    return head ? head.remoteMtime : null;
  }

  /** Upload a local file and return the metadata to record. */
  private async uploadLocal(localPath: string, remotePath: string, beforeUpload?: (readMtime: number) => Promise<void>): Promise<UploadMetadata> {
    const transferManager = this.requireTransfer();
    const stat = await this.adapter.stat(localPath);
    if (!stat || stat.type === 'folder') throw new Error(`File not found: ${localPath}`);
    const content = await this.adapter.readBinary(localPath);
    // A cloud placeholder (iCloud) or a file mid-write can read back shorter
    // than its size. Uploading that would replace the note with a fragment.
    if (typeof stat.size === 'number' && content.byteLength < stat.size) {
      throw new ChangedSinceAnalysis(
        `read ${content.byteLength} of ${stat.size} bytes (file still downloading or being written); will retry next sync`
      );
    }
    const previous = this.requireMetadata().getFileMetadata(localPath);
    let remoteMtime = Math.max(stat.mtime, previous?.pendingRestoreMtime ?? 0);
    if (previous && previous.remoteMtime > previous.localMtime &&
        remoteMtime <= previous.remoteMtime + MTIME_TOLERANCE_MS) {
      // A follow-up edit must not reuse a timestamp from before the recovery.
      remoteMtime = previous.remoteMtime + 2 * MTIME_TOLERANCE_MS;
    }
    const response = await withRetry(async () => {
      try {
        if (beforeUpload) await beforeUpload(stat.mtime);
      } catch (error) {
        if (error instanceof ChangedSinceAnalysis) return error;
        throw error;
      }
      return transferManager.upload(remotePath, content, remoteMtime, stat.mtime);
    }, RETRY('upload', remotePath));
    if (response instanceof ChangedSinceAnalysis) throw response;
    return { localMtime: stat.mtime, remoteMtime, size: content.byteLength, ...response };
  }

  /**
   * Write downloaded content to the vault and return the mtime the file
   * actually has afterwards. Recording the remote mtime instead made every
   * download look like a local edit on the next sync.
   */
  private async writeLocal(path: string, content: ArrayBuffer, remoteMtime: number, beforeWrite?: () => Promise<boolean>): Promise<number> {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      const parentDir = path.slice(0, slash);
      if (!(await this.adapter.exists(parentDir))) {
        await this.adapter.mkdir(parentDir);
      }
    }
    await this.downloadWriter.write(path, content, remoteMtime, beforeWrite ?? (async () => {
      if (await this.adapter.exists(path)) throw new ChangedSinceAnalysis('local file appeared during sync');
      return false;
    }));
    const written = await this.localMtime(path);
    if (written === null) throw new Error(`File missing after write: ${path}`);
    return written;
  }

  /** Delegate the destination to Obsidian and require a tracked vault entry. */
  private async trashLocal(path: string, deletionPolicy?: PreviewDeletionPolicy): Promise<void> {
    const vault = this.plugin.app.vault;
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      throw new ChangedSinceAnalysis('path is no longer an indexed file; will re-check next sync');
    }
    const { app } = this.plugin;
    const option = localTrashOption(app);
    if (deletionPolicy && option !== deletionPolicy.localTrashOption) {
      throw new ChangedSinceAnalysis('Obsidian’s Deleted files setting changed; review a fresh plan');
    }
    if (typeof app.fileManager.trashFile === 'function') {
      await app.fileManager.trashFile(file);
    } else {
      // Obsidian before 1.6.6 does not expose FileManager.trashFile.
      if (option === 'none') await vault.delete(file, true);
      else await vault.trash(file, option === 'system');
    }
    // Some Obsidian versions resolve instead of throwing on a failed system trash.
    if (await this.adapter.exists(path)) {
      throw new Error('Obsidian did not remove the file');
    }
  }

  /** Maintenance for a manual sync that found nothing to preview. */
  pruneRemoteTrash(): Promise<void> {
    return this.runExclusive(() => this.pruneRemoteTrashUnlocked());
  }

  private async pruneRemoteTrashUnlocked(): Promise<void> {
    const shouldPrune = () => (this.plugin.settings.remoteTrashRetention ?? '30-days') === '30-days';
    if (!shouldPrune()) return;

    const metadata = this.requireMetadata();
    const state = metadata.getState();
    const now = Date.now();
    const last = state.lastTrashPruneAt;
    if (last !== undefined && now - last < DAY_MS) return;

    state.lastTrashPruneAt = now;
    try {
      await metadata.saveLocal(state);
      if (shouldPrune()) await this.requireTransfer().pruneRemoteTrash(now - 30 * DAY_MS, shouldPrune);
    } catch (error) {
      logger.warn('QStorage trash cleanup failed:', error);
    }
  }

  private async executePlanUnlocked(
    plan: SyncPlan,
    onProgress?: ProgressCallback,
    deletionPolicy?: PreviewDeletionPolicy,
    shouldStop?: () => boolean,
    onPhase?: (progress: ApplyPhase) => void,
  ): Promise<SyncResult> {
    const transferManager = this.requireTransfer();
    const metadataManager = this.requireMetadata();

    const result: SyncResult = {
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      retainedRemotely: 0,
      trashedLocally: 0,
      conflicts: plan.conflicts.length,
      skipped: [],
      errors: [],
      unreadable: [...plan.unreadable],
      duplicateNames: [...plan.duplicateNames],
    };

    const total = plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;
    let done = 0;
    const stopped = () => this.stopping || shouldStop?.();

    const guarded = (action: SyncAction, run: () => Promise<void>) => async () => {
      if (stopped()) return;
      onProgress?.(action.path, done, total);
      try {
        await run();
      } catch (error: any) {
        if (error instanceof ChangedSinceAnalysis) {
          logger.warn(`Skipped ${action.path}: ${error.message}`);
          result.skipped.push({ path: action.path, reason: error.message });
        } else {
          logger.error(`${action.type} failed for ${action.path}:`, error);
          result.errors.push({ path: action.path, error: classifyS3Error(error).message });
        }
      }
      done++;
      onProgress?.(action.path, done, total);
    };

    const newUploads = new Map<SyncAction, UploadMetadata>();
    const recordUpload = (action: SyncAction, { localMtime, remoteMtime, size }: UploadMetadata) => {
      metadataManager.updateFileMetadata(action.path, { localMtime, remoteMtime, size, syncedAt: Date.now(), hash: '' });
      result.uploaded++;
    };

    // Uploads: never overwrite a remote copy that changed after analysis.
    await transferManager.executeWithConcurrency(plan.uploads.map(action => guarded(action, async () => {
      const remotePath = remotePathOf(action);
      const metadata = await this.uploadLocal(localPathOf(action), remotePath, async () => {
        if (!this.sameMtime(await this.currentRemoteMtime(remotePath), action.remoteMtime)) {
          throw new ChangedSinceAnalysis('remote copy changed during sync; will re-check next sync');
        }
      });
      if (action.remoteMtime === null) newUploads.set(action, metadata);
      else {
        await this.requireUploadedObject(remotePath, metadata);
        recordUpload(action, metadata);
      }
    })), 3);

    if (newUploads.size > 0) {
      onPhase?.({ stage: 'verify' });
      let missing = await this.verifyNewUploads(newUploads, recordUpload, result.errors);
      for (let attempt = 1; missing.size && attempt <= MAX_MISSING_UPLOAD_RETRIES && !stopped(); attempt++) {
        onPhase?.({ stage: 'retry', count: missing.size, attempt, maxAttempts: MAX_MISSING_UPLOAD_RETRIES });
        const retried = new Map<SyncAction, UploadMetadata>();
        await transferManager.executeWithConcurrency([...missing].map(([action, metadata]) => async () => {
          if (stopped()) return;
          const localPath = localPathOf(action), remotePath = remotePathOf(action);
          try {
            const uploaded = await this.uploadLocal(localPath, remotePath, async readMtime => {
              if (stopped()) throw new ChangedSinceAnalysis('sync stopped before retrying the upload');
              if (await this.currentRemoteMtime(remotePath) !== null) {
                throw new ChangedSinceAnalysis('file appeared in QStorage; review it on the next sync');
              }
              const stat = await this.adapter.stat(localPath);
              if (stopped()) throw new ChangedSinceAnalysis('sync stopped before retrying the upload');
              if (readMtime !== metadata.localMtime || stat?.mtime !== metadata.localMtime || stat.size !== metadata.size) {
                throw new ChangedSinceAnalysis('local file changed before the upload retry; review it on the next sync');
              }
            });
            retried.set(action, uploaded);
          } catch (error: any) {
            missing.delete(action);
            if (error instanceof ChangedSinceAnalysis) result.skipped.push({ path: action.path, reason: error.message });
            else result.errors.push({ path: action.path, error: classifyS3Error(error).message });
          }
        }), 2);
        for (const action of retried.keys()) missing.delete(action);
        if (retried.size > 0) onPhase?.({ stage: 'verify' });
        const stillMissing = await this.verifyNewUploads(retried, recordUpload, result.errors);
        for (const [action, metadata] of stillMissing) missing.set(action, metadata);
      }
      for (const action of missing.keys()) result.errors.push({ path: action.path, error: UNVERIFIED_UPLOAD });
    }

    // Downloads: never overwrite a local file edited after analysis.
    await transferManager.executeWithConcurrency(plan.downloads.map(action => guarded(action, async () => {
      const remotePath = remotePathOf(action), localPath = localPathOf(action);
      const { content, remoteMtime, fileMtime } = await withRetry(
        () => transferManager.downloadFile(remotePath, action.size), RETRY('download', remotePath)
      );
      const localMtime = await this.writeLocal(localPath, content, fileMtime, async () => {
        if (!this.sameMtime(await this.localMtime(localPath), action.localMtime)
          || (action.localMtime === null && await this.adapter.exists(localPath))) {
          throw new ChangedSinceAnalysis('local file changed during sync; will re-check next sync');
        }
        return action.localMtime !== null;
      });
      metadataManager.updateFileMetadata(action.path, {
        localMtime, remoteMtime, syncedAt: Date.now(), size: content.byteLength, hash: '',
      });
      result.downloaded++;
    })), transferManager.downloadConcurrency);

    // Remote deletions: only if the file is still gone locally and unchanged remotely.
    for (const action of plan.deletions) {
      if (stopped()) break;
      await guarded(action, async () => {
        const remotePath = remotePathOf(action);
        const checkDeletion = async () => {
          const remoteNow = await this.currentRemoteMtime(remotePath);
          if (remoteNow !== null && !this.sameMtime(remoteNow, action.remoteMtime)) {
            throw new ChangedSinceAnalysis('remote copy changed during sync; kept');
          }
          if (await this.adapter.exists(localPathOf(action))) {
            throw new ChangedSinceAnalysis('file reappeared locally; kept');
          }
          return remoteNow !== null;
        };
        const retained = await withRetry(async () => {
          try {
            if (!(await checkDeletion())) return false;
            const retention = this.plugin.settings.remoteTrashRetention ?? '30-days';
            if (deletionPolicy && retention !== deletionPolicy.remoteTrashRetention) {
              throw new ChangedSinceAnalysis('QStorage retention changed; review a fresh plan');
            }
            if (retention === 'none') {
              await transferManager.deleteRemote(remotePath);
              return false;
            }
            await transferManager.trashRemote(remotePath, checkDeletion);
            return isRecoverablePath(remotePath);
          } catch (error) {
            if (error instanceof ChangedSinceAnalysis) return error;
            throw error;
          }
        }, RETRY('deletion', remotePath));
        if (retained instanceof ChangedSinceAnalysis) throw retained;
        if (retained) result.retainedRemotely++;
        metadataManager.removeFileMetadata(action.path);
        result.deleted++;
      })();
    }

    // Local deletions: follow Obsidian’s preference, only if unchanged here.
    for (const action of plan.localDeletions) {
      if (stopped()) break;
      await guarded(action, async () => {
        const localPath = localPathOf(action);
        if ((await this.currentRemoteMtime(remotePathOf(action))) !== null) {
          throw new ChangedSinceAnalysis('file reappeared remotely; kept');
        }
        const localNow = await this.localMtime(localPath);
        if (localNow !== null && localNow !== action.localMtime) {
          throw new ChangedSinceAnalysis('local file changed during sync; kept');
        }
        if (localNow !== null) {
          await this.trashLocal(localPath, deletionPolicy);
        }
        metadataManager.removeFileMetadata(action.path);
        result.trashedLocally++;
      })();
    }

    onPhase?.({ stage: 'finish' });
    for (const path of plan.staleMetadata) {
      metadataManager.removeFileMetadata(path);
    }

    // META-05: persist after the operations above; failed files keep their old metadata.
    const state = metadataManager.getState();
    state.lastSyncedAt = Date.now();
    await metadataManager.saveLocal(state);

    if (!stopped()) await this.pruneRemoteTrashUnlocked();
    return result;
  }

  private async verifyNewUploads(
    uploads: ReadonlyMap<SyncAction, UploadMetadata>,
    recordUpload: (action: SyncAction, metadata: UploadMetadata) => void,
    errors: SyncResult['errors'],
  ): Promise<Map<SyncAction, UploadMetadata>> {
    const transfer = this.requireTransfer();
    const missing = new Map<SyncAction, UploadMetadata>();
    let listed = new Map<string, { size: number; etag?: string }>();
    // QStorage has acknowledged new uploads that were subsequently missing.
    // One paginated listing checks the bulk of a first sync in a few requests.
    if (uploads.size >= MIN_BATCH_UPLOAD_VERIFICATION) {
      try {
        const files = await withRetry(() => transfer.listRemoteFiles());
        listed = new Map(files.map(file => [file.key, file]));
      } catch (error) {
        logger.warn('Could not verify the new upload batch:', error);
        for (const action of uploads.keys()) errors.push({ path: action.path, error: UNVERIFIED_UPLOAD });
        return missing;
      }
    }

    await transfer.executeWithConcurrency([...uploads].map(([action, metadata]) => async () => {
      const path = remotePathOf(action);
      const object = listed.get(path);
      if (!metadata.etag || object?.etag !== metadata.etag || object.size !== metadata.size) {
        try {
          const head = await withRetry(() => transfer.headFile(path), RETRY('upload verification', path));
          if (!head && !object) {
            missing.set(action, metadata);
            return;
          }
          if (!head || !this.matchesUpload(head, metadata)) throw new Error(UNVERIFIED_UPLOAD);
        } catch (error) {
          logger.warn(`Could not verify the new upload for ${action.path}:`, error);
          errors.push({ path: action.path, error: UNVERIFIED_UPLOAD });
          return;
        }
      }
      recordUpload(action, metadata);
    }), 3);
    return missing;
  }

  private matchesUpload(head: { size: number; remoteMtime: number; etag: string; uploadId?: string }, metadata: UploadVerification): boolean {
    return head.size === metadata.size && head.remoteMtime === metadata.remoteMtime
      && head.uploadId === metadata.uploadId && (!metadata.etag || head.etag === metadata.etag);
  }

  private async requireUploadedObject(path: string, metadata: UploadVerification): Promise<void> {
    const head = await withRetry(() => this.requireTransfer().headFile(path), RETRY('upload verification', path));
    if (!head || !this.matchesUpload(head, metadata)) throw new Error(UNVERIFIED_UPLOAD);
  }

  private async executeConflictResolutionsUnlocked(
    resolutions: ConflictResolution[],
    onProgress?: ProgressCallback
  ): Promise<ConflictResult> {
    const transferManager = this.requireTransfer();
    const metadataManager = this.requireMetadata();
    const result: ConflictResult = { uploaded: 0, downloaded: 0, conflictCopies: 0, skipped: [], errors: [] };
    const total = resolutions.length;
    let done = 0;

    for (const resolution of resolutions) {
      if (this.stopping) break;
      const path = resolution.path;
      const localPath = localPathOf(resolution), remotePath = remotePathOf(resolution);
      onProgress?.(path, done, total);
      try {
        let choice = resolution.choice;
        const keepNewer = choice === 'keep_newer';
        if (keepNewer) {
          if (!hasNewerConflictVersion(resolution.localMtime, resolution.remoteMtime)) {
            throw new ChangedSinceAnalysis('there is no known newer version; select a different resolution');
          }
          choice = resolution.localMtime > resolution.remoteMtime ? 'keep_local' : 'keep_remote';
        }

        // The normal tolerance can hide a reversal of the timestamp order.
        const matchesReviewedMtime = (actual: number | null, expected: number) =>
          keepNewer ? actual === expected : this.sameMtime(actual, expected);
        const ensureRemoteUnchanged = async () => {
          if (!matchesReviewedMtime(await this.currentRemoteMtime(remotePath), resolution.remoteMtime)) {
            throw new ChangedSinceAnalysis('remote copy changed again; resolve it on the next sync');
          }
        };

        if (choice === 'keep_local') {
          const uploaded = await this.uploadLocal(localPath, remotePath, async readMtime => {
            if (keepNewer && (!matchesReviewedMtime(readMtime, resolution.localMtime) ||
                !matchesReviewedMtime(await this.localMtime(localPath), resolution.localMtime))) {
              throw new ChangedSinceAnalysis('local file changed again; resolve it on the next sync');
            }
            await ensureRemoteUnchanged();
          });
          await this.requireUploadedObject(remotePath, uploaded);
          const { localMtime, remoteMtime, size } = uploaded;
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime, syncedAt: Date.now(), size, hash: '' });
          result.uploaded++;
        } else if (choice === 'keep_remote') {
          const { content, remoteMtime, fileMtime } = await withRetry(() => transferManager.downloadFile(remotePath), RETRY('download', remotePath));
          if (keepNewer) {
            if (!matchesReviewedMtime(remoteMtime, resolution.remoteMtime)) {
              throw new ChangedSinceAnalysis('remote copy changed again; resolve it on the next sync');
            }
            await ensureRemoteUnchanged();
          }
          const localMtime = await this.writeLocal(localPath, content, fileMtime, async () => {
            if (!matchesReviewedMtime(await this.localMtime(localPath), resolution.localMtime)) {
              throw new ChangedSinceAnalysis('local file changed again; resolve it on the next sync');
            }
            return true;
          });
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime, syncedAt: Date.now(), size: content.byteLength, hash: '' });
          result.downloaded++;
        } else {
          // keep_both: save the remote version as a conflict copy, then push the local version.
          const { content, fileMtime, remoteMtime } = await withRetry(() => transferManager.downloadFile(remotePath), RETRY('download', remotePath));
          if (!this.sameMtime(remoteMtime, resolution.remoteMtime)) {
            throw new ChangedSinceAnalysis('remote copy changed again; resolve it on the next sync');
          }
          await ensureRemoteUnchanged();
          // Next to the local file on disk; tracked and uploaded under its canonical name.
          const conflictLocalPath = this.generateConflictCopyPath(localPath);
          const conflictPath = canonicalPath(conflictLocalPath);
          const copyLocalMtime = await this.writeLocal(conflictLocalPath, content, fileMtime);
          const receipt = await withRetry(() => transferManager.upload(conflictPath, content, copyLocalMtime), RETRY('upload', conflictPath));
          await this.requireUploadedObject(conflictPath, { remoteMtime: copyLocalMtime, size: content.byteLength, ...receipt });
          metadataManager.updateFileMetadata(conflictPath, {
            localMtime: copyLocalMtime, remoteMtime: copyLocalMtime, syncedAt: Date.now(), size: content.byteLength, hash: '',
          });
          result.conflictCopies++;

          const uploaded = await this.uploadLocal(localPath, remotePath, ensureRemoteUnchanged);
          await this.requireUploadedObject(remotePath, uploaded);
          const { localMtime, remoteMtime: uploadedMtime, size } = uploaded;
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime: uploadedMtime, size, syncedAt: Date.now(), hash: '' });
          result.uploaded++;
        }
      } catch (error: any) {
        if (error instanceof ChangedSinceAnalysis) {
          logger.warn(`Skipped conflict ${path}: ${error.message}`);
          result.skipped.push({ path, reason: error.message });
        } else {
          logger.error(`Conflict resolution failed for ${path}:`, error);
          result.errors.push({ path, error: classifyS3Error(error).message });
        }
      }
      done++;
      onProgress?.(path, done, total);
    }

    const state = metadataManager.getState();
    state.lastSyncedAt = Date.now();
    await metadataManager.saveLocal(state);
    return result;
  }

  /**
   * Insert -conflict-YYYY-MM-DDTHH-MM-SS before the extension.
   * Example: notes/meeting.md -> notes/meeting-conflict-2026-02-12T14-30-00.md
   */
  private generateConflictCopyPath(originalPath: string): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

    const lastSlash = originalPath.lastIndexOf('/');
    const directory = lastSlash >= 0 ? originalPath.substring(0, lastSlash + 1) : '';
    const filename = lastSlash >= 0 ? originalPath.substring(lastSlash + 1) : originalPath;
    const lastDot = filename.lastIndexOf('.');
    if (lastDot > 0) {
      return `${directory}${filename.substring(0, lastDot)}-conflict-${timestamp}${filename.substring(lastDot)}`;
    }
    return `${directory}${filename}-conflict-${timestamp}`;
  }
}

