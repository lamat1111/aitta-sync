/**
 * Sync Engine Type Definitions
 *
 * Core types for tracking file synchronization state between local vault and QStorage.
 */

/**
 * FileMetadata - per-file tracking record (META-02)
 *
 * Stores metadata for a single file to determine sync actions.
 */
export interface FileMetadata {
  path: string;           // Relative vault path (also S3 key base)
  localMtime: number;     // Local file mtime (epoch ms)
  remoteMtime: number;    // Remote file mtime from x-amz-meta-mtime (epoch ms)
  hash: string;           // MD5 hash of file contents
  syncedAt: number;       // Timestamp of last successful sync (epoch ms)
  size: number;           // File size in bytes
}

/**
 * SyncState - full metadata state (META-01)
 *
 * Complete synchronization state persisted locally and backed up to QStorage.
 */
export interface SyncState {
  version: number;        // Schema version (start at 1)
  lastSyncedAt: number;   // Timestamp of last completed sync
  files: Record<string, FileMetadata>; // Keyed by relative vault path
}

/**
 * SyncActionType enum
 *
 * Types of sync operations that can be performed on a file.
 */
export type SyncActionType = 'upload' | 'download' | 'delete_remote' | 'conflict' | 'unchanged';

/**
 * SyncAction - individual file action produced by analyzer
 *
 * Represents a single sync operation to be performed.
 */
export interface SyncAction {
  type: SyncActionType;
  path: string;           // Relative vault path
  localMtime?: number;
  remoteMtime?: number;
  size?: number;
  reason: string;         // Human-readable reason (e.g., "local file newer")
}

/**
 * SyncPlan - result of analysis
 *
 * Complete plan for synchronizing local and remote state.
 */
export interface SyncPlan {
  uploads: SyncAction[];
  downloads: SyncAction[];
  deletions: SyncAction[];
  conflicts: SyncAction[];
  unchanged: SyncAction[];
  excludedCount: number;
}

/**
 * ExclusionConfig - for exclusion engine
 *
 * Configuration for file exclusion patterns.
 */
export interface ExclusionConfig {
  userPatterns: string[];  // From settings (one per line)
}

/**
 * ConflictResolutionChoice - user's choice for resolving a conflict
 *
 * Options for handling files that changed both locally and remotely.
 */
export type ConflictResolutionChoice = 'keep_local' | 'keep_remote' | 'keep_newer' | 'keep_both';

/**
 * ConflictResolution - resolution decision for a single conflict
 *
 * Records user's choice for how to resolve a specific file conflict.
 */
export interface ConflictResolution {
  path: string;
  choice: ConflictResolutionChoice;
  localMtime: number;
  remoteMtime: number;
}

/**
 * SyncResult - result of sync execution
 *
 * Summary of operations performed during sync.
 */
export interface SyncResult {
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  errors: Array<{ path: string; error: string }>;
}

/**
 * SyncStatus - represents the current sync state for status bar display
 */
export type SyncStatus = 'synced' | 'syncing' | 'paused' | 'error' | 'not-configured';
