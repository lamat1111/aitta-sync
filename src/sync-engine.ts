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

import type { S3Client } from '@aws-sdk/client-s3';
import type QStorageSyncPlugin from './main';
import { createQStorageClient, normalizeBucketPrefix, type QStorageCredentials } from './qstorage-client';
import { FileTransferManager } from './file-transfer';
import { SyncMetadataManager } from './sync-metadata';
import { ExclusionEngine } from './exclusion';
import { SyncAnalyzer, mtimesEqual, LEGACY_METADATA_KEY, type ContentCompareCache } from './sync-analyzer';
import type { SyncAction, SyncPlan, SyncResult, ConflictResolution } from './sync-types';
import { withRetry, classifyS3Error, retryDefaults } from './error-handler';
import { logger } from './logger';
import { canonicalPath } from './path-names';

type ProgressCallback = (current: string, done: number, total: number) => void;

export type AutoSyncOutcome =
  | { kind: 'nothing'; unreadable: string[] }
  | { kind: 'synced'; result: SyncResult }
  | { kind: 'conflicts'; count: number }
  | { kind: 'mass-deletion'; count: number };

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
  private bucketName = '';
  private prefix = '';

  private compareCache: ContentCompareCache = new Map();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;

  constructor(
    private plugin: QStorageSyncPlugin,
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
    this.exclusionEngine = new ExclusionEngine({ userPatterns });

    this.metadataManager = new SyncMetadataManager(this.plugin, () => `${this.bucketName}/${this.prefix}`);
    await this.metadataManager.initialize();
  }

  /** The normalized prefix this engine syncs with. */
  getPrefix(): string {
    return this.prefix;
  }

  isBusy(): boolean {
    return this.busy;
  }

  /** Run fn after every previously queued operation has finished. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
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

  analyze(): Promise<SyncPlan> {
    return this.runExclusive(() => this.analyzeUnlocked());
  }

  /** Execute a plan as-is (used by tests and callers that just analyzed). */
  executePlan(plan: SyncPlan, onProgress?: ProgressCallback): Promise<SyncResult> {
    return this.runExclusive(() => this.executePlanUnlocked(plan, onProgress));
  }

  /**
   * Auto-sync: analyze and execute in one locked step. Never executes a plan
   * with conflicts or a suspicious number of deletions; the caller pauses.
   */
  syncAuto(): Promise<AutoSyncOutcome> {
    return this.runExclusive(async () => {
      const plan = await this.analyzeUnlocked();
      if (plan.conflicts.length > 0) {
        return { kind: 'conflicts', count: plan.conflicts.length };
      }
      if (plan.massDeletion) {
        return { kind: 'mass-deletion', count: plan.deletions.length + plan.localDeletions.length };
      }
      const changes = plan.uploads.length + plan.downloads.length + plan.deletions.length
        + plan.localDeletions.length + plan.staleMetadata.length;
      if (changes === 0) {
        return { kind: 'nothing', unreadable: plan.unreadable };
      }
      const result = await this.executePlanUnlocked(plan);
      return { kind: 'synced', result };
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
    onProgress?: ProgressCallback
  ): Promise<{ result: SyncResult; conflictResult: ConflictResult | null }> {
    return this.runExclusive(async () => {
      const fresh = await this.analyzeUnlocked();
      const skipped: Array<{ path: string; reason: string }> = [];

      const freshByPath = new Map<string, SyncAction>();
      for (const list of [fresh.uploads, fresh.downloads, fresh.deletions, fresh.localDeletions, fresh.conflicts]) {
        for (const action of list) freshByPath.set(action.path, action);
      }
      const keep = (list: SyncAction[]): SyncAction[] => {
        const kept: SyncAction[] = [];
        for (const action of list) {
          const now = freshByPath.get(action.path);
          if (now && now.type === action.type) {
            kept.push(now);
          } else {
            skipped.push({ path: action.path, reason: 'changed since the preview; run Sync again' });
          }
        }
        return kept;
      };

      const plan: SyncPlan = {
        ...fresh,
        uploads: keep(previewed.uploads),
        downloads: keep(previewed.downloads),
        deletions: keep(previewed.deletions),
        localDeletions: keep(previewed.localDeletions),
        conflicts: [],
      };

      let conflictResult: ConflictResult | null = null;
      if (resolutions && resolutions.length > 0) {
        const stillConflicting: ConflictResolution[] = [];
        for (const r of resolutions) {
          const now = freshByPath.get(r.path);
          if (now && now.type === 'conflict') {
            stillConflicting.push({ ...r, localPath: now.localPath, remotePath: now.remotePath });
          } else {
            skipped.push({ path: r.path, reason: 'conflict changed since the preview; run Sync again' });
          }
        }
        conflictResult = await this.executeConflictResolutionsUnlocked(stillConflicting, onProgress);
      }

      const offset = resolutions?.length ?? 0;
      const result = await this.executePlanUnlocked(plan, (current, done, total) =>
        onProgress?.(current, offset + done, offset + total)
      );
      result.skipped.unshift(...skipped);
      return { result, conflictResult };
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
      await transferManager.executeWithConcurrency(tasks, 3);
      return outcome;
    });
  }

  destroy(): void {
    this.client = null;
    this.transferManager = null;
    this.metadataManager = null;
    this.exclusionEngine = null;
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

  private async analyzeUnlocked(): Promise<SyncPlan> {
    if (!this.exclusionEngine) throw new Error('SyncEngine not initialized');
    const analyzer = new SyncAnalyzer(
      this.plugin.app.vault,
      this.requireTransfer(),
      this.requireMetadata(),
      this.exclusionEngine,
      this.compareCache
    );
    const plan = await analyzer.analyze();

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
  private async uploadLocal(localPath: string, remotePath: string): Promise<{ localMtime: number; size: number }> {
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
    await withRetry(() => transferManager.upload(remotePath, content, stat.mtime), RETRY('upload', remotePath));
    return { localMtime: stat.mtime, size: content.byteLength };
  }

  /**
   * Write downloaded content to the vault and return the mtime the file
   * actually has afterwards. Recording the remote mtime instead made every
   * download look like a local edit on the next sync.
   */
  private async writeLocal(path: string, content: ArrayBuffer, remoteMtime: number): Promise<number> {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      const parentDir = path.slice(0, slash);
      if (!(await this.adapter.exists(parentDir))) {
        await this.adapter.mkdir(parentDir);
      }
    }
    await this.adapter.writeBinary(path, content, remoteMtime > 0 ? { mtime: remoteMtime } : undefined);
    const written = await this.localMtime(path);
    if (written === null) throw new Error(`File missing after write: ${path}`);
    return written;
  }

  /** Move a local file to the vault's .trash folder (recoverable). */
  private async trashLocal(path: string): Promise<void> {
    const vault = this.plugin.app.vault;
    const file = vault.getAbstractFileByPath(path);
    if (file) {
      await vault.trash(file, false);
    } else {
      await this.adapter.trashLocal(path);
    }
  }

  private async executePlanUnlocked(plan: SyncPlan, onProgress?: ProgressCallback): Promise<SyncResult> {
    const transferManager = this.requireTransfer();
    const metadataManager = this.requireMetadata();

    const result: SyncResult = {
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      trashedLocally: 0,
      conflicts: plan.conflicts.length,
      skipped: [],
      errors: [],
      unreadable: [...plan.unreadable],
    };

    const total = plan.uploads.length + plan.downloads.length + plan.deletions.length + plan.localDeletions.length;
    let done = 0;

    const guarded = (action: SyncAction, run: () => Promise<void>) => async () => {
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

    // Uploads: never overwrite a remote copy that changed after analysis.
    await transferManager.executeWithConcurrency(plan.uploads.map(action => guarded(action, async () => {
      if (!this.sameMtime(await this.currentRemoteMtime(remotePathOf(action)), action.remoteMtime)) {
        throw new ChangedSinceAnalysis('remote copy changed during sync; will re-check next sync');
      }
      const { localMtime, size } = await this.uploadLocal(localPathOf(action), remotePathOf(action));
      metadataManager.updateFileMetadata(action.path, {
        localMtime, remoteMtime: localMtime, syncedAt: Date.now(), size, hash: '',
      });
      result.uploaded++;
    })), 3);

    // Downloads: never overwrite a local file edited after analysis.
    await transferManager.executeWithConcurrency(plan.downloads.map(action => guarded(action, async () => {
      const remotePath = remotePathOf(action), localPath = localPathOf(action);
      const { content, remoteMtime } = await withRetry(
        () => transferManager.downloadFile(remotePath), RETRY('download', remotePath)
      );
      if (!this.sameMtime(await this.localMtime(localPath), action.localMtime)) {
        throw new ChangedSinceAnalysis('local file changed during sync; will re-check next sync');
      }
      const localMtime = await this.writeLocal(localPath, content, remoteMtime);
      metadataManager.updateFileMetadata(action.path, {
        localMtime, remoteMtime, syncedAt: Date.now(), size: content.byteLength, hash: '',
      });
      result.downloaded++;
    })), 3);

    // Remote deletions: only if the file is still gone locally and unchanged remotely.
    for (const action of plan.deletions) {
      await guarded(action, async () => {
        if ((await this.localMtime(localPathOf(action))) !== null) {
          throw new ChangedSinceAnalysis('file reappeared locally; kept');
        }
        const remotePath = remotePathOf(action);
        const remoteNow = await this.currentRemoteMtime(remotePath);
        if (remoteNow !== null && !this.sameMtime(remoteNow, action.remoteMtime)) {
          throw new ChangedSinceAnalysis('remote copy changed during sync; kept');
        }
        if (remoteNow !== null) {
          await withRetry(() => transferManager.trashRemote(remotePath), RETRY('deletion', remotePath));
        }
        metadataManager.removeFileMetadata(action.path);
        result.deleted++;
      })();
    }

    // Local deletions (deleted on another device): move to .trash, only if unchanged here.
    for (const action of plan.localDeletions) {
      await guarded(action, async () => {
        const localPath = localPathOf(action);
        const localNow = await this.localMtime(localPath);
        if (localNow !== null && !this.sameMtime(localNow, action.localMtime)) {
          throw new ChangedSinceAnalysis('local file changed during sync; kept');
        }
        if ((await this.currentRemoteMtime(remotePathOf(action))) !== null) {
          throw new ChangedSinceAnalysis('file reappeared remotely; kept');
        }
        if (localNow !== null) {
          await this.trashLocal(localPath);
        }
        metadataManager.removeFileMetadata(action.path);
        result.trashedLocally++;
      })();
    }

    for (const path of plan.staleMetadata) {
      metadataManager.removeFileMetadata(path);
    }

    // META-05: persist after the operations above; failed files keep their old metadata.
    const state = metadataManager.getState();
    state.lastSyncedAt = Date.now();
    await metadataManager.saveLocal(state);

    return result;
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
      const path = resolution.path;
      const localPath = localPathOf(resolution), remotePath = remotePathOf(resolution);
      onProgress?.(path, done, total);
      try {
        let choice = resolution.choice;
        if (choice === 'keep_newer') {
          choice = resolution.localMtime > resolution.remoteMtime ? 'keep_local' : 'keep_remote';
        }

        // Whatever gets overwritten must still be the version the user saw.
        if (choice !== 'keep_remote' && !this.sameMtime(await this.currentRemoteMtime(remotePath), resolution.remoteMtime)) {
          throw new ChangedSinceAnalysis('remote copy changed again; resolve it on the next sync');
        }
        if (choice === 'keep_remote' && !this.sameMtime(await this.localMtime(localPath), resolution.localMtime)) {
          throw new ChangedSinceAnalysis('local file changed again; resolve it on the next sync');
        }

        if (choice === 'keep_local') {
          const { localMtime, size } = await this.uploadLocal(localPath, remotePath);
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime: localMtime, syncedAt: Date.now(), size, hash: '' });
          result.uploaded++;
        } else if (choice === 'keep_remote') {
          const { content, remoteMtime } = await withRetry(() => transferManager.downloadFile(remotePath), RETRY('download', remotePath));
          const localMtime = await this.writeLocal(localPath, content, remoteMtime);
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime, syncedAt: Date.now(), size: content.byteLength, hash: '' });
          result.downloaded++;
        } else {
          // keep_both: save the remote version as a conflict copy, then push the local version.
          const { content, remoteMtime } = await withRetry(() => transferManager.downloadFile(remotePath), RETRY('download', remotePath));
          // Next to the local file on disk; tracked and uploaded under its canonical name.
          const conflictLocalPath = this.generateConflictCopyPath(localPath);
          const conflictPath = canonicalPath(conflictLocalPath);
          const copyLocalMtime = await this.writeLocal(conflictLocalPath, content, remoteMtime);
          await withRetry(() => transferManager.upload(conflictPath, content, copyLocalMtime), RETRY('upload', conflictPath));
          metadataManager.updateFileMetadata(conflictPath, {
            localMtime: copyLocalMtime, remoteMtime: copyLocalMtime, syncedAt: Date.now(), size: content.byteLength, hash: '',
          });

          const { localMtime, size } = await this.uploadLocal(localPath, remotePath);
          metadataManager.updateFileMetadata(path, { localMtime, remoteMtime: localMtime, syncedAt: Date.now(), size, hash: '' });
          result.conflictCopies++;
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

