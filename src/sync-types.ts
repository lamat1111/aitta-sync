/**
 * Sync Engine Type Definitions
 *
 * Core types for tracking file synchronization state between local vault and QStorage.
 */

/**
 * FileMetadata - per-file tracking record (META-02)
 *
 * Stores the state of a file as of its last successful sync on THIS device.
 */
export interface FileMetadata {
  path: string;           // Canonical (NFC) vault path
  localMtime: number;     // Local file mtime as read back from disk after the sync (epoch ms)
  remoteMtime: number;    // Remote mtime (x-amz-meta-mtime, else LastModified) after the sync (epoch ms)
  hash: string;           // Reserved; always '' in v1
  syncedAt: number;       // Timestamp of last successful sync (epoch ms)
  size: number;           // File size in bytes
  pendingRestoreMtime?: number; // Minimum remote mtime for the next upload of a recovered file
  remoteListing?: RemoteListing; // Listing fingerprint confirmed to carry remoteMtime (see RemoteListing)
  configSyncPaused?: true; // This baseline predates a pause and cannot be used after re-enabling sync
  /**
   * When this device first found the file missing from QStorage and could not
   * call it lost (a deletion record, or no way to tell). From then on it is a
   * deletion to review, never re-uploaded as lost, even once records expire.
   */
  remoteDeletionSeenAt?: number;
}

/**
 * What ListObjectsV2 showed for the remote object when a HeadObject confirmed
 * its mtime equals the record's remoteMtime. While the listing still shows the
 * same ETag, size and LastModified, the object is the same one, so its mtime
 * is known without another HeadObject. Every metadata update clears it.
 */
export interface RemoteListing {
  etag: string;
  size: number;
  lastModified: number;   // LIST LastModified (epoch ms)
  mtime: number;          // remote mtime the HeadObject returned
}

/**
 * SyncState - full metadata state (META-01)
 *
 * Persisted locally only. It describes what this device last synced with one
 * specific bucket + prefix; state written for another target is discarded.
 */
export interface SyncState {
  version: number;        // Schema version
  lastTrashPruneAt?: number; // Last attempt on this device for this target (epoch ms)
  lastCheckedAt?: number; // Last complete analysis of the whole vault on this device (epoch ms)
  lastSyncedAt: number;   // Timestamp of last completed sync
  target?: string;        // "<bucket>/<prefix>" this state belongs to
  files: Record<string, FileMetadata>; // Keyed by relative vault path
}

/**
 * Types of sync operations that can be performed on a file.
 */
export type SyncActionType =
  | 'upload'
  | 'download'
  | 'delete_remote'
  | 'delete_local'
  | 'conflict'
  | 'unchanged';

/**
 * SyncAction - individual file action produced by analyzer
 *
 * localMtime/remoteMtime record what the analyzer observed (null = file absent
 * on that side). Execution re-checks them so a stale plan cannot overwrite or
 * delete something that changed after analysis.
 */
export interface SyncAction {
  type: SyncActionType;
  path: string;             // Canonical (NFC) vault path; identifies the file and its sync history
  localPath?: string;       // Exact on-disk name to read or write (defaults to path)
  remotePath?: string;      // Exact bucket key, relative to the prefix (defaults to path)
  localMtime: number | null;
  remoteMtime: number | null;
  size?: number;
  reason: string;           // Human-readable reason (e.g., "local file newer")
  untracked?: boolean;      // Unchanged but not yet in metadata: record it so deletions propagate later
  /**
   * Upload of a file QStorage lost (missing without a trash copy): re-upload it
   * with the remote mtime it had, so devices that synced it see no change.
   */
  restoreRemoteMtime?: number;
}

/**
 * SyncPlan - result of analysis
 */
export interface SyncPlan {
  uploads: SyncAction[];
  downloads: SyncAction[];
  deletions: SyncAction[];        // Remote deletions
  localDeletions: SyncAction[];   // Local files removed according to Obsidian’s preference
  conflicts: SyncAction[];
  unchanged: SyncAction[];
  staleMetadata: string[];        // Paths gone on both sides; metadata to drop
  unreadable: string[];           // Could not stat locally or HEAD remotely; left alone this sync
  unreadableReasons: Record<string, string>; // Why each unreadable path was left alone, for the user
  duplicateNames: string[];       // Subset of unreadable: same name twice in different Unicode forms
  excludedCount: number;
  localFileCount: number;
  remoteFileCount: number;
  trackedFileCount: number;       // Files in sync metadata before this plan
  massDeletion: boolean;          // Deletions look like an accident; needs explicit confirmation
  massLoss?: boolean;             // So many lost files (re-uploads) that auto-sync asks first
}

/**
 * ExclusionConfig - for exclusion engine
 */
export interface ExclusionConfig {
  userPatterns: string[];  // From settings (one per line)
  syncCommunityPlugins?: boolean;
  syncObsidianConfig?: boolean;
  hiddenFolders?: string[];  // Extra hidden folders this device syncs (canonical, vault-relative)
}

export type ConfigSyncGroup = 'syncCommunityPlugins' | 'syncObsidianConfig';

/**
 * ConflictResolutionChoice - user's choice for resolving a conflict
 */
export type ConflictResolutionChoice = 'keep_local' | 'keep_remote' | 'keep_newer' | 'keep_both';

export function hasNewerConflictVersion(localMtime: number, remoteMtime: number): boolean {
  return localMtime > 0 && remoteMtime > 0 && localMtime !== remoteMtime;
}

/**
 * ConflictResolution - resolution decision for a single conflict
 */
export interface ConflictResolution {
  path: string;
  localPath?: string;       // As in SyncAction; filled in from the fresh analysis before execution
  remotePath?: string;
  choice: ConflictResolutionChoice;
  localMtime: number;
  remoteMtime: number;
}

/**
 * SyncResult - result of sync execution
 */
export interface SyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;          // Remote deletions
  retainedRemotely: number; // Completed deletions with a copy available to the restore command
  trashedLocally: number;   // Local files removed according to Obsidian’s preference
  conflicts: number;
  skipped: Array<{ path: string; reason: string }>; // Changed since analysis; left for next sync
  errors: Array<{ path: string; error: string }>;
  unreadable: string[];     // Could not be checked this time; left untouched
  unreadableReasons?: Record<string, string>; // Why, per unreadable path
  duplicateNames: string[]; // Unreadable because of equivalent Unicode paths
}
