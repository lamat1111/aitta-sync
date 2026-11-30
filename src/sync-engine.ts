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
import { FileTransferManager, type HeadResult, type UploadReceipt } from './file-transfer';
import { SyncMetadataManager } from './sync-metadata';
import { ExclusionEngine, isHiddenPath, parseHiddenFolders } from './exclusion';
import {
  SyncAnalyzer, SyncAnalysisStopped, mtimesEqual, LEGACY_METADATA_KEY, MTIME_TOLERANCE_MS, TRASH_RECORD_TRUST_MS,
  type ContentCompareCache,
} from './sync-analyzer';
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
// QStorage can acknowledge an upload and then keep serving the previous
// version, or no object at all (measured 2026-11-30, see the overwrite probe).
const MAX_UPLOAD_RETRIES = 3;
const HOUR_MS = 60 * 60 * 1000;
const UNVERIFIED_UPLOAD = 'QStorage could not confirm the new upload. The local file was kept for the next sync.';

type TransferOutcome = Pick<SyncResult, 'downloaded' | 'errors'>;
type ProgressCallback = (current: string, done: number, total: number, result: TransferOutcome) => void;
type ApplyPhase =
  | { stage: 'verify' | 'finish' }
  | { stage: 'retry'; count: number; attempt: number; maxAttempts: number };

export type PreviewProgress =
  | { stage: 'recheck'; progress: AnalysisProgress }
  | { stage: 'apply'; path: string; done: number; total: number; downloaded: number; failed: number }
  | ApplyPhase;

type UploadMetadata = UploadReceipt & { localMtime: number; remoteMtime: number; size: number };
type UploadVerification = Omit<UploadMetadata, 'localMtime'>;

/** An upload waiting for QStorage to confirm it. */
interface PendingUpload {
  metadata: UploadMetadata;
  /** The remote version the first attempt replaced, as seen right before it (null: none). */
  baseline: HeadResult | null;
  /** Upload IDs of every attempt, to recognise one of our own earlier attempts. */
  attempts: ReadonlySet<string>;
}

interface UploadOptions {
  /** Checks right before each PUT; throw ChangedSinceAnalysis to skip. Receives the mtime read with the content. */
  beforeUpload?: (readMtime: number) => Promise<void>;
  /** Remote mtime of the version this upload replaces, if any. */
  replacing?: number | null;
  /** Exact remote mtime to write instead of a new one (re-upload of a lost file). */
  restoreRemoteMtime?: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
    const exclusionConfig = {
      userPatterns,
      syncCommunityPlugins: settings.syncCommunityPlugins,
      syncObsidianConfig: settings.syncObsidianConfig,
      hiddenFolders: parseHiddenFolders(settings.extraHiddenFolders),
    };
    this.exclusionEngine = new ExclusionEngine(exclusionConfig, staging, pluginDir, this.plugin.app.vault.configDir);
    this.downloadWriter = new DownloadWriter(this.adapter, staging);

    this.metadataManager = new SyncMetadataManager(this.plugin, () => `${this.bucketName}/${this.prefix}`);
    const state = await this.metadataManager.initialize();
    let historyChanged = false;
    // A baseline recorded before a path left the sync scope is stale once it
    // comes back: both copies may have changed meanwhile without Aitta seeing it.
    for (const [path, history] of Object.entries(state.files)) {
      const group = this.exclusionEngine.configSyncGroup(path);
      const paused = (group && exclusionConfig[group] === false) || this.exclusionEngine.isHiddenOutOfScope(path);
      if (paused && !history.configSyncPaused) {
        history.configSyncPaused = true;
        historyChanged = true;
      }
    }
    if (historyChanged) await this.metadataManager.saveLocal(state);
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
      const transfer = this.requireTransfer();
      await transfer.executeWithConcurrency(objects.map(object => async () => {
        if (!object.key.startsWith(prefix)) return;
        const relative = object.key.slice(this.prefix.length);
        const copy = parseTrashCopy(relative, object.lastModified, object.etag);
        if (!copy) return;
        // An empty object is either a deleted empty note or a deletion record
        // (written when retention is off); only the metadata tells them apart.
        if (object.size === 0) {
          const head = await withRetry(() => transfer.headFile(relative), RETRY('head', relative));
          if (!head || head.deletionRecord) return;
        }
        copies.push(copy);
      }));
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
      // Many files gone at once (an emptied bucket or prefix): ask first.
      if (plan.massLoss) {
        const lost = plan.uploads.filter(action => action.restoreRemoteMtime !== undefined).length;
        return { kind: 'remote-missing', count: lost, fullyChecked: plan.unreadable.length === 0 };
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
      const conflictResult = resolutions?.length
        ? await this.executeConflictResolutionsUnlocked(stillConflicting, (path, done, _total, outcome) => {
          onProgress?.({ stage: 'apply', path, done, total, downloaded: outcome.downloaded, failed: outcome.errors.length });
        })
        : null;
      const result = await this.executePlanUnlocked(plan, (path, done, _total, outcome) => {
        onProgress?.({
          stage: 'apply', path, done: conflictCount + done, total,
          downloaded: outcome.downloaded + (conflictResult?.downloaded ?? 0),
          failed: outcome.errors.length + (conflictResult?.errors.length ?? 0),
        });
      },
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
  migratePrefix(oldPrefix: string, onProgress?: (path: string, done: number, total: number) => void): Promise<MigrationResult> {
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
    // A file missing from QStorage without a trash copy was lost, not deleted,
    // only if every deletion leaves a copy that is still there. Copies are
    // pruned after 30 days, and this device may keep none (then it assumes
    // the other devices do not either).
    const state = this.requireMetadata().getState();
    const checkedAt = Math.max(state.lastCheckedAt ?? 0, state.lastSyncedAt ?? 0);
    const trustTrashRecords = (this.plugin.settings.remoteTrashRetention ?? '30-days') !== 'none'
      && checkedAt > 0 && Date.now() - checkedAt < TRASH_RECORD_TRUST_MS;
    const analyzer = new SyncAnalyzer(
      this.plugin.app.vault,
      this.requireTransfer(),
      this.requireMetadata(),
      this.exclusionEngine,
      this.compareCache,
      () => this.stopping || Boolean(shouldStop?.()),
      trustTrashRecords,
    );
    let plan: SyncPlan;
    try {
      plan = await analyzer.analyze(this.downloadWriter.awaitingIndex, onProgress, scope, previousInventory);
    } finally {
      // Keep what was confirmed even if the analysis stopped or failed later:
      // each confirmation stands on its own and saves a request next time.
      await this.saveObservations(analyzer.confirmedListings, analyzer.deletionsSeen, analyzer.deletionsUndone);
    }
    this.inventories.set(plan, analyzer.inventory);
    onProgress?.({ stage: 'finish' });
    if (!scope) await this.markVaultChecked();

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

  /** Record a complete analysis; at most hourly, to avoid a write per auto-sync. */
  private async markVaultChecked(): Promise<void> {
    const metadataManager = this.requireMetadata();
    const state = metadataManager.getState();
    const now = Date.now();
    if (now - (state.lastCheckedAt ?? 0) < HOUR_MS) return;
    state.lastCheckedAt = now;
    try {
      await metadataManager.saveLocal(state);
    } catch (error) {
      logger.warn('Could not save the vault check time:', error);
    }
  }

  private async saveObservations(
    listings: ReadonlyMap<string, RemoteListing>, deletionsSeen: ReadonlySet<string>, deletionsUndone: ReadonlySet<string>,
  ): Promise<void> {
    const metadataManager = this.requireMetadata();
    let changed = false;
    for (const [path, listing] of listings) {
      if (metadataManager.recordRemoteListing(path, listing)) changed = true;
    }
    const now = Date.now();
    for (const path of deletionsSeen) {
      if (metadataManager.markRemoteDeletionSeen(path, now)) changed = true;
    }
    for (const path of deletionsUndone) {
      if (metadataManager.markRemoteDeletionSeen(path, undefined)) changed = true;
    }
    if (!changed) return;
    try {
      await metadataManager.saveLocal(metadataManager.getState());
    } catch (error) {
      // The next analysis checks these files again.
      logger.warn('Could not save what this QStorage check found:', error);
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

  /** The remote object right now, or null if it is gone. */
  private currentRemoteHead(path: string): Promise<HeadResult | null> {
    return withRetry(() => this.requireTransfer().headFile(path), RETRY('head', path));
  }

  /** Remote mtime right now, or null if the object is gone. */
  private async currentRemoteMtime(path: string): Promise<number | null> {
    const head = await this.currentRemoteHead(path);
    return head ? head.remoteMtime : null;
  }

  /** Upload a local file and return the metadata to record. */
  private async uploadLocal(localPath: string, remotePath: string, options: UploadOptions = {}): Promise<UploadMetadata> {
    const { beforeUpload, replacing, restoreRemoteMtime } = options;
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
    let remoteMtime = restoreRemoteMtime ?? Math.max(stat.mtime, previous?.pendingRestoreMtime ?? 0);
    // Never replace a version with an older or equal timestamp (clock skew
    // between devices, a resolved conflict, a follow-up edit after a recovery):
    // other devices read an older remote version as QStorage going back.
    const floor = Math.max(replacing ?? 0, previous?.remoteMtime ?? 0);
    if (restoreRemoteMtime === undefined && floor > 0 && remoteMtime <= floor + MTIME_TOLERANCE_MS) {
      remoteMtime = floor + 2 * MTIME_TOLERANCE_MS;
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

  /**
   * Delegate the destination to Obsidian and require a tracked vault entry.
   * Hidden files have no vault entry by design, so they go through the adapter
   * with the same Deleted files setting.
   */
  private async trashLocal(path: string, deletionPolicy?: PreviewDeletionPolicy): Promise<void> {
    const vault = this.plugin.app.vault;
    const { app } = this.plugin;
    const option = localTrashOption(app);
    if (deletionPolicy && option !== deletionPolicy.localTrashOption) {
      throw new ChangedSinceAnalysis('Obsidian’s Deleted files setting changed; review a fresh plan');
    }
    if (isHiddenPath(path)) {
      const stat = await this.adapter.stat(path);
      if (stat?.type !== 'file') throw new ChangedSinceAnalysis('file is no longer on this device; will re-check next sync');
      if (option === 'none') await this.adapter.remove(path);
      else if (option === 'local' || !(await this.adapter.trashSystem(path))) await this.adapter.trashLocal(path);
      if (await this.adapter.exists(path)) throw new Error('Obsidian did not remove the file');
      return;
    }
    const file = vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      throw new ChangedSinceAnalysis('path is no longer an indexed file; will re-check next sync');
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
    const retention = this.plugin.settings.remoteTrashRetention ?? '30-days';
    // Without retention this device still writes empty deletion records;
    // expire those (only those) like trash copies.
    const recordsOnly = retention === 'none';
    const shouldPrune = () => (this.plugin.settings.remoteTrashRetention ?? '30-days') === retention;
    if (retention === 'forever') return;

    const metadata = this.requireMetadata();
    const state = metadata.getState();
    const now = Date.now();
    const last = state.lastTrashPruneAt;
    if (last !== undefined && now - last < DAY_MS) return;

    state.lastTrashPruneAt = now;
    try {
      await metadata.saveLocal(state);
      if (shouldPrune()) await this.requireTransfer().pruneRemoteTrash(now - 30 * DAY_MS, shouldPrune, recordsOnly);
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
      unreadableReasons: { ...plan.unreadableReasons },
      duplicateNames: [...plan.duplicateNames],
    };

    const total = plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;
    let done = 0;
    const stopped = () => this.stopping || shouldStop?.();

    const guarded = (action: SyncAction, run: () => Promise<void>) => async () => {
      if (stopped()) return;
      onProgress?.(action.path, done, total, result);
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
      onProgress?.(action.path, done, total, result);
    };

    const recordUpload = (action: SyncAction, { localMtime, remoteMtime, size }: UploadMetadata) => {
      metadataManager.updateFileMetadata(action.path, { localMtime, remoteMtime, size, syncedAt: Date.now(), hash: '' });
      result.uploaded++;
    };

    // Uploads: never overwrite a remote copy that changed after analysis.
    const uploaded = new Map<SyncAction, PendingUpload>();
    await transferManager.executeWithConcurrency(plan.uploads.map(action => guarded(action, async () => {
      const remotePath = remotePathOf(action);
      let baseline = null as HeadResult | null;
      const metadata = await this.uploadLocal(localPathOf(action), remotePath, {
        replacing: action.remoteMtime,
        restoreRemoteMtime: action.restoreRemoteMtime,
        beforeUpload: async () => {
          baseline = await this.currentRemoteHead(remotePath);
          if (!this.sameMtime(baseline?.remoteMtime ?? null, action.remoteMtime)) {
            throw new ChangedSinceAnalysis('remote copy changed during sync; will re-check next sync');
          }
        },
      });
      uploaded.set(action, { metadata, baseline, attempts: new Set([metadata.uploadId]) });
    })), 3);

    // QStorage acknowledges some uploads it never stores: new objects that do
    // not appear, and overwrites that leave the old version or no object.
    // Retry those, but only over the version replaced or our own attempt.
    if (uploaded.size > 0) {
      onPhase?.({ stage: 'verify' });
      const pending = await this.verifyUploads(uploaded, recordUpload, result.errors);
      for (let attempt = 1; pending.size && attempt <= MAX_UPLOAD_RETRIES && !stopped(); attempt++) {
        onPhase?.({ stage: 'retry', count: pending.size, attempt, maxAttempts: MAX_UPLOAD_RETRIES });
        await sleep(retryDefaults.baseDelay);
        const retried = new Map<SyncAction, PendingUpload>();
        await transferManager.executeWithConcurrency([...pending].map(([action, upload]) => async () => {
          if (stopped()) return;
          const localPath = localPathOf(action), remotePath = remotePathOf(action);
          const expected = upload.metadata;
          try {
            const metadata = await this.uploadLocal(localPath, remotePath, {
              replacing: action.remoteMtime,
              restoreRemoteMtime: action.restoreRemoteMtime,
              beforeUpload: async readMtime => {
                if (stopped()) throw new ChangedSinceAnalysis('sync stopped before retrying the upload');
                if (!this.isRetryable(await this.currentRemoteHead(remotePath), upload)) {
                  throw new ChangedSinceAnalysis(upload.baseline
                    ? 'remote copy changed during sync; review it on the next sync'
                    : 'file appeared in QStorage; review it on the next sync');
                }
                const stat = await this.adapter.stat(localPath);
                if (stopped()) throw new ChangedSinceAnalysis('sync stopped before retrying the upload');
                if (readMtime !== expected.localMtime || stat?.mtime !== expected.localMtime || stat.size !== expected.size) {
                  throw new ChangedSinceAnalysis('local file changed before the upload retry; review it on the next sync');
                }
              },
            });
            retried.set(action, { ...upload, metadata, attempts: new Set([...upload.attempts, metadata.uploadId]) });
          } catch (error: any) {
            pending.delete(action);
            if (error instanceof ChangedSinceAnalysis) result.skipped.push({ path: action.path, reason: error.message });
            else result.errors.push({ path: action.path, error: classifyS3Error(error).message });
          }
        }), 2);
        for (const action of retried.keys()) pending.delete(action);
        if (retried.size > 0) onPhase?.({ stage: 'verify' });
        const stillPending = await this.verifyUploads(retried, recordUpload, result.errors);
        for (const [action, upload] of stillPending) pending.set(action, upload);
      }
      for (const action of pending.keys()) {
        if (stopped()) result.skipped.push({ path: action.path, reason: 'sync stopped before QStorage confirmed the upload' });
        else result.errors.push({ path: action.path, error: UNVERIFIED_UPLOAD });
      }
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
              // No copy, but an empty record, so other devices see a deletion
              // rather than a file QStorage lost (which they would re-upload).
              await transferManager.recordDeletion(remotePath, checkDeletion);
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

  /**
   * Confirm uploads with QStorage. Records the confirmed ones and returns those
   * worth retrying: QStorage shows no object, the version they replaced, or
   * one of our own earlier attempts. Anything else is another writer's version.
   */
  private async verifyUploads(
    uploads: ReadonlyMap<SyncAction, PendingUpload>,
    recordUpload: (action: SyncAction, metadata: UploadMetadata) => void,
    errors: SyncResult['errors'],
  ): Promise<Map<SyncAction, PendingUpload>> {
    const transfer = this.requireTransfer();
    const pending = new Map<SyncAction, PendingUpload>();
    const unverified = (action: SyncAction) => errors.push({ path: action.path, error: UNVERIFIED_UPLOAD });
    let toCheck = [...uploads];
    let listed = new Map<string, { size: number; etag?: string }>();
    // One paginated listing checks the bulk of a first sync in a few requests.
    // Only new objects: a dropped overwrite with the same bytes keeps the same
    // ETag and size, so only the upload ID read by HeadObject tells them apart.
    const fresh = toCheck.filter(([, upload]) => upload.baseline === null);
    if (fresh.length >= MIN_BATCH_UPLOAD_VERIFICATION) {
      try {
        const files = await withRetry(() => transfer.listRemoteFiles());
        listed = new Map(files.map(file => [file.key, file]));
      } catch (error) {
        logger.warn('Could not verify the new upload batch:', error);
        for (const [action] of fresh) unverified(action);
        toCheck = toCheck.filter(([, upload]) => upload.baseline !== null);
      }
    }

    await transfer.executeWithConcurrency(toCheck.map(([action, upload]) => async () => {
      const path = remotePathOf(action);
      const { metadata } = upload;
      const object = upload.baseline === null ? listed.get(path) : undefined;
      if (metadata.etag && object?.etag === metadata.etag && object.size === metadata.size) {
        recordUpload(action, metadata);
        return;
      }
      let head: HeadResult | null;
      try {
        head = await withRetry(() => transfer.headFile(path), RETRY('upload verification', path));
      } catch (error) {
        logger.warn(`Could not verify the upload of ${action.path}:`, error);
        unverified(action);
        return;
      }
      if (head && this.matchesUpload(head, metadata)) {
        recordUpload(action, metadata);
      } else if (this.isRetryable(head, upload)) {
        logger.warn(`QStorage did not keep the upload of ${action.path} (${head ? 'previous version still there' : 'no object'}).`);
        pending.set(action, upload);
      } else {
        logger.warn(`Another version of ${action.path} replaced the upload in QStorage.`);
        unverified(action);
      }
    }), 3);
    return pending;
  }

  /** Whether the remote object is one a retry of this upload may replace. */
  private isRetryable(head: HeadResult | null, upload: PendingUpload): boolean {
    if (!head) return true;
    if (head.uploadId !== undefined && upload.attempts.has(head.uploadId)) return true;
    const base = upload.baseline;
    return base !== null && head.etag === base.etag && head.size === base.size
      && head.remoteMtime === base.remoteMtime && head.uploadId === base.uploadId;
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
      onProgress?.(path, done, total, result);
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
          const uploaded = await this.uploadLocal(localPath, remotePath, {
            replacing: resolution.remoteMtime,
            beforeUpload: async readMtime => {
              if (keepNewer && (!matchesReviewedMtime(readMtime, resolution.localMtime) ||
                  !matchesReviewedMtime(await this.localMtime(localPath), resolution.localMtime))) {
                throw new ChangedSinceAnalysis('local file changed again; resolve it on the next sync');
              }
              await ensureRemoteUnchanged();
            },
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

          const uploaded = await this.uploadLocal(localPath, remotePath, {
            replacing: resolution.remoteMtime, beforeUpload: ensureRemoteUnchanged,
          });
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
      onProgress?.(path, done, total, result);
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

