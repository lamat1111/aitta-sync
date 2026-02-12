# PRD: Obsidian QStorage Sync Plugin

## Introduction

Build an Obsidian plugin to back up and sync vault data using Quilibrium's QStorage - an S3-compatible decentralized object storage service. The plugin will enable reliable multi-device sync with privacy-first, censorship-resistant storage on the Quilibrium network.

Unlike traditional cloud sync solutions, this plugin leverages QStorage's built-in protocol-level encryption and decentralized architecture, eliminating single points of failure and providing true data sovereignty.

## Goals

- Enable smart bidirectional sync between local vault and QStorage (newer file wins)
- Support vault restoration/download to new devices from QStorage
- Provide manual "Sync Now" with preview of changes before execution
- Give users control with optional auto-sync and pause/resume capability
- Implement timestamp-based conflict detection with user resolution
- Provide clear sync preview showing uploads, downloads, and conflicts
- Maintain simple, intuitive UX suitable for non-technical Obsidian users
- Leverage QStorage's S3 compatibility for reliable storage operations

## User Stories

### US-001: Configure QStorage credentials
**Description:** As a user, I want to configure my QStorage credentials in the plugin settings so I can connect to my QStorage bucket.

**Acceptance Criteria:**
- [ ] Settings panel includes fields for: Access Key ID, Secret Access Key, Bucket Name
- [ ] Settings panel shows QStorage endpoint (https://qstorage.quilibrium.com) as read-only info
- [ ] Settings panel shows region (q-world-1) as read-only info
- [ ] Credentials are stored securely in Obsidian's data storage
- [ ] Optional bucket prefix field for organizing multiple vaults in one bucket
- [ ] "Test Connection" button validates credentials and bucket access
- [ ] Clear error messages if credentials are invalid or bucket doesn't exist
- [ ] Link to QConsole documentation for obtaining credentials
- [ ] Typecheck passes

### US-002: Manual sync with preview
**Description:** As a user, I want to click "Sync Now" and see exactly what will change before it happens so I have full control and visibility.

**Acceptance Criteria:**
- [ ] "Sync Now" button in settings and status bar
- [ ] Button click triggers sync analysis (compare local vs remote files)
- [ ] Sync preview modal shows before any changes:
  - Files to upload (local newer): count + expandable list with paths
  - Files to download (remote newer): count + expandable list with paths
  - Conflicts (both changed): count + expandable list with paths
  - Files unchanged: count (collapsed by default)
- [ ] Preview shows total: "↑ 5 uploads, ↓ 3 downloads, ⚠ 2 conflicts"
- [ ] User can expand each section to see individual file paths
- [ ] "Proceed" button executes sync, "Cancel" aborts
- [ ] During sync, progress indicator shows files processed / total
- [ ] Conflicts require user resolution before proceeding (see US-011)
- [ ] Success notification shows: "✓ Synced: 5 uploaded, 3 downloaded"
- [ ] Typecheck passes

### US-003: Smart bidirectional sync logic
**Description:** As a user, I want the plugin to automatically determine sync direction based on timestamps so newer files always win without manual direction selection.

**Acceptance Criteria:**
- [ ] For each file, plugin compares local mtime vs remote mtime (from S3 object metadata)
- [ ] If local is newer: file queued for upload
- [ ] If remote is newer: file queued for download
- [ ] If mtimes equal: no action (already synced)
- [ ] If both changed since last sync: marked as conflict
- [ ] Plugin stores file mtime in S3 object metadata on upload (custom header)
- [ ] Plugin retrieves remote mtime from S3 HeadObject or ListObjectsV2
- [ ] Deletions detected: if file exists in sync metadata but not locally, queue for remote deletion
- [ ] New files detected: if no sync metadata exists, queue for upload (local) or download (remote)
- [ ] Typecheck passes

### US-004: Optional automatic sync on file change
**Description:** As a user, I want the option to enable automatic syncing so my vault stays backed up without clicking "Sync Now" every time.

**Acceptance Criteria:**
- [ ] Settings include toggle: "Enable automatic sync on file change" (disabled by default)
- [ ] When enabled, file create/modify/rename/delete events trigger sync within 5 seconds
- [ ] Debouncing prevents rapid successive edits from causing multiple syncs (wait 3s of inactivity)
- [ ] Auto-sync uses same smart bidirectional logic as manual sync
- [ ] Auto-sync skips preview modal, executes sync directly
- [ ] Conflicts during auto-sync pause the sync and show notification: "Sync paused - conflicts need resolution"
- [ ] Status indicator shows "Syncing..." during auto-sync
- [ ] Errors during auto-sync shown as non-intrusive notification
- [ ] Toggle state persists across Obsidian restarts
- [ ] Typecheck passes

### US-005: Pause and resume sync
**Description:** As a user, I want to pause automatic syncing when working offline or to reduce bandwidth usage, and resume it later.

**Acceptance Criteria:**
- [ ] "Pause Auto-Sync" button in settings and status bar
- [ ] When paused, button changes to "Resume Auto-Sync"
- [ ] Pause state persists across Obsidian restarts
- [ ] While paused, no automatic syncs occur (file change events ignored)
- [ ] Status indicator shows "Auto-sync paused" when disabled
- [ ] Manual "Sync Now" button still works when auto-sync is paused
- [ ] On resume, plugin does NOT immediately sync queued changes
- [ ] On resume, status returns to "Synced ✓" or "Ready to sync"
- [ ] User can click "Sync Now" after resume to sync accumulated changes
- [ ] Typecheck passes

### US-006: File exclusion patterns
**Description:** As a user, I want to exclude certain files or folders from sync so I can keep local-only files (e.g., workspace settings, large videos).

**Acceptance Criteria:**
- [ ] Settings include "Exclude Patterns" text area (one pattern per line)
- [ ] Supports glob patterns: `*.tmp`, `workspace.json`, `attachments/videos/**`
- [ ] Default exclusions pre-filled: `.obsidian/workspace.json`, `.obsidian/workspace-mobile.json`, `.trash/`
- [ ] Excluded files are never uploaded to QStorage
- [ ] Excluded files already in QStorage are not deleted (remain in cloud)
- [ ] Excluded files not downloaded during sync
- [ ] Pattern validation shows error for invalid glob syntax
- [ ] Patterns persist across Obsidian restarts
- [ ] Sync preview shows excluded file count (collapsed): "ℹ 12 files excluded"
- [ ] Typecheck passes

### US-007: Sync status indicator
**Description:** As a user, I want to see the current sync status at a glance so I know if my vault is backed up.

**Acceptance Criteria:**
- [ ] Status bar item shows sync status icon + text
- [ ] States: "Synced ✓" | "Syncing..." | "Paused" | "Error ⚠" | "Not configured"
- [ ] Clicking status bar item opens plugin settings
- [ ] "Syncing..." shows spinner animation
- [ ] "Synced ✓" shows timestamp of last successful sync
- [ ] "Error ⚠" shows brief error message, click for details
- [ ] Status updates in real-time during sync operations
- [ ] Typecheck passes

### US-008: Sync metadata tracking
**Description:** As a developer, I want to track sync state for each file so we can detect changes, conflicts, and deletions accurately.

**Acceptance Criteria:**
- [ ] Sync metadata stored in `.obsidian/plugins/qstorage-sync/sync-state.json`
- [ ] Metadata tracks for each file:
  - `path`: relative vault path
  - `localMtime`: local file modification timestamp
  - `remoteMtime`: remote file modification timestamp (from S3 metadata)
  - `hash`: MD5 hash of file content
  - `syncedAt`: timestamp of last successful sync
  - `size`: file size in bytes
- [ ] Metadata includes `sync-metadata.json` backup in QStorage bucket (uploaded after each sync)
- [ ] On plugin load, download `.sync-metadata.json` from QStorage if local metadata missing
- [ ] Metadata used to detect: new files, changed files, deleted files, conflicts
- [ ] Metadata updated only after successful sync operation
- [ ] Local metadata file excluded from sync (not uploaded)
- [ ] Typecheck passes

### US-009: Error handling and recovery
**Description:** As a user, I want clear error messages and automatic retry for transient failures so syncing is reliable even with network issues.

**Acceptance Criteria:**
- [ ] Network errors (timeout, connection refused) trigger 3 retry attempts with exponential backoff
- [ ] Auth errors (invalid credentials, 403) show clear message: "Check your credentials in settings"
- [ ] Bucket not found error shows: "Bucket '[name]' does not exist. Create it in QConsole."
- [ ] Rate limit errors (429) wait and retry automatically
- [ ] File-specific errors (e.g., one file fails) don't block other files from syncing
- [ ] Failed uploads logged to console with full error details
- [ ] After 3 retries, error shown in notification with "Retry" button
- [ ] Sync state metadata only updated after successful upload (no partial state)
- [ ] Typecheck passes

### US-010: Settings validation and user guidance
**Description:** As a user, I want helpful guidance and validation in settings so I can configure the plugin correctly without trial and error.

**Acceptance Criteria:**
- [ ] All required fields (Access Key, Secret Key, Bucket Name) have "required" indicator
- [ ] Empty required fields show validation error on "Test Connection"
- [ ] "Test Connection" attempts S3 ListObjectsV2 on configured bucket
- [ ] Success message: "✓ Connected to bucket '[name]' on QStorage"
- [ ] Failure message includes specific error (invalid credentials, bucket not found, network error)
- [ ] Settings panel includes "Getting Started" section with links to:
  - QConsole (https://console.quilibrium.com)
  - QStorage documentation
  - Creating a bucket guide
- [ ] Tooltip on "Bucket Prefix" explains: "Optional. Use to store multiple vaults in one bucket (e.g., 'vault-main')"
- [ ] Typecheck passes

### US-011: Conflict resolution
**Description:** As a user, I want to resolve sync conflicts when a file changed on both local and remote since last sync, so I don't lose work.

**Acceptance Criteria:**
- [ ] Conflict detected when: both local and remote mtime newer than last sync
- [ ] Sync preview shows conflicts section: "⚠ 2 conflicts"
- [ ] Clicking "Proceed" on sync preview with conflicts opens conflict resolution modal
- [ ] Conflict modal shows each conflict with:
  - File path
  - Local modification time
  - Remote modification time
  - Options: [Keep Local] [Keep Remote] [Keep Newer (recommended)] [Keep Both]
- [ ] "Keep Newer" compares mtimes and chooses newer automatically
- [ ] "Keep Both" creates copy: `filename-conflict-YYYY-MM-DD.ext` for older version
- [ ] User must resolve all conflicts before sync proceeds
- [ ] Conflict resolution saved and applied during sync execution
- [ ] After resolution, sync continues with resolved actions
- [ ] Typecheck passes

### US-012: Force Full Sync
**Description:** As a user, I want to force a complete re-analysis of all files to resolve persistent sync issues or recover from corrupted metadata.

**Acceptance Criteria:**
- [ ] "Force Full Sync" button in Advanced settings section
- [ ] Button shows warning: "This will re-analyze all files. Continue?"
- [ ] Clears local sync metadata (sync-state.json)
- [ ] Re-downloads .sync-metadata.json from QStorage if exists
- [ ] Performs full sync analysis of all vault files
- [ ] Shows sync preview as normal manual sync
- [ ] User can proceed with or cancel the sync after preview
- [ ] Typecheck passes

### US-013: Bucket prefix migration
**Description:** As a user, I want to migrate my synced files when changing the bucket prefix so I don't leave orphaned files in QStorage.

**Acceptance Criteria:**
- [ ] "Migrate Files from Old Prefix" button appears when bucket prefix is changed
- [ ] Button only visible if sync metadata exists (previous sync detected)
- [ ] Clicking button shows confirmation: "Migrate X files from '[old-prefix]' to '[new-prefix]'?"
- [ ] Migration process:
  - Lists all objects under old prefix using ListObjectsV2
  - Copies each object to new prefix using CopyObject
  - Updates local sync metadata with new paths
  - Optionally deletes old objects (user checkbox: "Delete old files after migration")
- [ ] Progress indicator shows: "Migrating X/Y files..."
- [ ] Success notification: "✓ Migrated X files to new prefix"
- [ ] Error handling: failed migrations logged, successful ones kept
- [ ] Typecheck passes

## Functional Requirements

**Configuration & Setup**
- FR-1: Plugin settings must store QStorage credentials (Access Key ID, Secret Access Key) securely in Obsidian data storage
- FR-2: Plugin must validate credentials and bucket access via "Test Connection" button using S3 ListObjectsV2
- FR-3: Plugin must use QStorage endpoint `https://qstorage.quilibrium.com` and region `q-world-1`
- FR-4: Plugin must support optional bucket prefix for organizing multiple vaults in one bucket

**Smart Bidirectional Sync**
- FR-5: Plugin must compare local file mtime vs remote file mtime to determine sync direction
- FR-6: Plugin must upload file if local mtime is newer than remote mtime (or remote doesn't exist)
- FR-7: Plugin must download file if remote mtime is newer than local mtime (or local doesn't exist)
- FR-8: Plugin must detect conflicts when both local and remote mtimes are newer than last sync timestamp
- FR-9: Plugin must store file mtime as S3 object metadata on upload (custom header: `x-amz-meta-mtime`)
- FR-10: Plugin must retrieve remote mtime from S3 object metadata via HeadObject or ListObjectsV2

**File Upload (Local → QStorage)**
- FR-11: Plugin must upload files using S3 PutObject API for files < 50MB
- FR-12: Plugin must upload files using S3 multipart upload API for files ≥ 50MB
- FR-13: Plugin must use file's relative vault path as S3 object key (e.g., "notes/2026-02-12.md")
- FR-14: Plugin must prepend bucket prefix to all object keys if configured (e.g., "my-vault/notes/2026-02-12.md")
- FR-15: Plugin must delete objects from QStorage when local files are deleted (S3 DeleteObject), even if local file moved to .trash (treat .trash as deleted)
- FR-16: Plugin must handle file renames as delete old key + upload new key

**File Download (QStorage → Local)**
- FR-17: Plugin must list all vault files in bucket using S3 ListObjectsV2 API (recursive)
- FR-18: Plugin must download files using S3 GetObject API
- FR-19: Plugin must create local files with relative paths matching S3 object keys
- FR-20: Plugin must overwrite existing local files during download only if remote is newer

**Sync Preview & Execution**
- FR-21: Plugin must analyze all files and categorize as: upload, download, conflict, or unchanged
- FR-22: Plugin must show sync preview modal before executing sync with expandable sections
- FR-23: Plugin must require user confirmation ("Proceed") before executing any sync changes
- FR-24: Plugin must handle conflicts by prompting user for resolution before sync execution
- FR-25: Plugin must support conflict resolution options: Keep Local, Keep Remote, Keep Newer, Keep Both
- FR-26: "Keep Both" must create conflict copy with filename: `original-conflict-YYYY-MM-DD.ext`

**Sync Metadata**
- FR-27: Plugin must maintain sync state metadata in `.obsidian/plugins/qstorage-sync/sync-state.json`
- FR-28: Sync metadata must track: file path, localMtime, remoteMtime, MD5 hash, last sync timestamp, size
- FR-29: Plugin must upload sync metadata as `.sync-metadata.json` to QStorage after each sync
- FR-30: Plugin must download `.sync-metadata.json` from QStorage in these cases: (a) first run if local metadata missing, (b) when "Force Full Sync" is triggered, (c) when local metadata fails validation (corrupted JSON)
- FR-31: Plugin must update metadata only after successful upload/download
- FR-32: Plugin must detect deletions by comparing current files vs sync metadata
- FR-33: For large vaults (10,000+ files), metadata file may reach ~1.5MB (150 bytes per file). Consider gzip compression for metadata upload in Phase 2 if size becomes an issue.

**File Exclusion**
- FR-34: Plugin must support glob pattern exclusions (e.g., `*.tmp`, `workspace.json`, `videos/**`)
- FR-35: Plugin must exclude files matching patterns from upload and download
- FR-36: Default exclusions must include: `.obsidian/workspace.json`, `.obsidian/workspace-mobile.json`, `.trash/`
- FR-37: Files in .trash are excluded but treated as deleted - remote copies in QStorage are deleted immediately

**Automatic Sync (Optional)**
- FR-38: Plugin must provide toggle to enable/disable automatic sync on file change
- FR-39: When auto-sync enabled, plugin must listen to Obsidian vault file events (create, modify, delete, rename)
- FR-40: Plugin must debounce file change events (wait 3 seconds of inactivity before syncing)
- FR-41: Plugin must trigger sync within 5 seconds of file change (after debounce)
- FR-42: Auto-sync must skip preview modal and execute sync directly (no user confirmation)
- FR-43: Auto-sync must pause and notify user if conflicts detected
- FR-44: Plugin must respect pause state (no auto-sync when paused)

**User Controls**
- FR-45: Plugin must provide "Sync Now" button in settings and status bar for manual sync
- FR-46: Plugin must provide "Pause Auto-Sync" / "Resume Auto-Sync" toggle in settings and status bar
- FR-47: Pause state must persist across Obsidian restarts
- FR-48: Manual "Sync Now" must work even when auto-sync is paused
- FR-49: Plugin must provide "Force Full Sync" option to re-analyze all files (clears local metadata, re-downloads from QStorage)
- FR-50: Plugin must provide "Migrate Files from Old Prefix" button when bucket prefix changes (copies files from old prefix to new)

**Status & Feedback**
- FR-51: Plugin must display status bar item with current sync state
- FR-52: Status states: "Synced ✓" | "Syncing..." | "Auto-sync paused" | "Conflicts need resolution" | "Error ⚠" | "Not configured"
- FR-53: Plugin must show progress indicator during sync (files processed / total, percentage, current file)
- FR-54: Plugin must show success notification after sync: "✓ Synced: X uploaded, Y downloaded"
- FR-55: Plugin must show error notifications for sync failures with actionable error messages

**Error Handling**
- FR-56: Plugin must retry transient errors (network timeout, connection refused) 3 times with exponential backoff
- FR-57: Plugin must show specific error messages for auth failures, bucket not found, rate limits
- FR-58: Plugin must continue syncing other files if one file fails (isolated error handling)
- FR-59: Plugin must log all errors to browser console with full details

**S3 SDK Integration**
- FR-60: Plugin must use AWS SDK for JavaScript v3 (@aws-sdk/client-s3) for S3 operations
- FR-61: Plugin must configure S3 client with custom endpoint, region, AWS Signature V4 auth, and `forcePathStyle: true`
- FR-62: Plugin must handle S3 error responses (XML error documents) and extract error codes
- FR-63: Plugin must use HeadObjectCommand to retrieve object metadata (including mtime) without downloading
- FR-64: Plugin must set custom metadata on upload: `Metadata: { mtime: fileModifiedTimestamp.toString() }`
- FR-65: Plugin must use CopyObject for bucket prefix migration (copy objects between prefixes)

## Non-Goals (Out of Scope for MVP)

**Phase 1 Exclusions:**
- ❌ Automatic conflict resolution (conflicts require user resolution)
- ❌ Smart merge conflict resolution for markdown files (text-level merging)
- ❌ Client-side end-to-end encryption on top of QStorage encryption (rely on QStorage protocol encryption)
- ❌ Multi-vault support (single vault only)
- ❌ Object versioning / version history (not using QStorage versioning yet)
- ❌ Bandwidth optimization (delta sync, compression)
- ❌ Mobile-specific optimizations (will test on mobile but not optimize initially)
- ❌ Sync scheduling (hourly, daily, etc.) - only auto-sync on change or manual
- ❌ Soft delete / trash for deletions (deletions are immediate and permanent)
- ❌ Sync analytics / usage statistics
- ❌ File size limits enforcement (no max file size)
- ❌ Automatic bucket creation (bucket must exist before plugin setup)

**Architectural Decisions:**
- ❌ Not forking existing plugins (remotely-save, obsidian-aws-s3-sync)
- ❌ Not implementing custom S3 API client (use AWS SDK v3)
- ❌ Not supporting multiple QStorage accounts simultaneously
- ❌ Not implementing manual sync direction selection (always smart bidirectional)

## Design Considerations

### UI/UX Requirements

**Settings Panel Layout:**
```
┌─────────────────────────────────────────┐
│ Obsidian QStorage Sync Settings        │
├─────────────────────────────────────────┤
│ Getting Started                          │
│ [i] Configure your QStorage credentials  │
│     from QConsole to enable sync.        │
│     → QConsole                           │
│     → QStorage Documentation             │
│                                          │
│ Connection Settings                      │
│ ┌─────────────────────────────────────┐ │
│ │ Access Key ID *     [___________]   │ │
│ │ Secret Access Key * [___________]   │ │
│ │ Bucket Name *       [___________]   │ │
│ │ Bucket Prefix       [___________]   │ │
│ │                     (optional)      │ │
│ │                                     │ │
│ │ Endpoint: https://qstorage...       │ │
│ │ Region: q-world-1                   │ │
│ │                                     │ │
│ │ [Test Connection]                   │ │
│ └─────────────────────────────────────┘ │
│                                          │
│ Sync Settings                            │
│ ┌─────────────────────────────────────┐ │
│ │ Auto Sync on File Change            │ │
│ │ [ ] Enable automatic sync           │ │
│ │     (off by default)                │ │
│ │                                     │ │
│ │ [Sync Now]  [Pause Auto-Sync]       │ │
│ └─────────────────────────────────────┘ │
│                                          │
│ File Exclusions                          │
│ ┌─────────────────────────────────────┐ │
│ │ Exclude patterns (one per line):    │ │
│ │ [                                 ] │ │
│ │ [.obsidian/workspace.json         ] │ │
│ │ [.obsidian/workspace-mobile.json  ] │ │
│ │ [.trash/                          ] │ │
│ │ [                                 ] │ │
│ │                                     │ │
│ │ Supports glob: *.tmp, videos/**     │ │
│ └─────────────────────────────────────┘ │
│                                          │
│ Advanced                                 │
│ ┌─────────────────────────────────────┐ │
│ │ [Force Full Sync]                   │ │
│ │ [Migrate Files from Old Prefix]     │ │
│ │ (visible only after prefix change)  │ │
│ └─────────────────────────────────────┘ │
└─────────────────────────────────────────┘
```

**Status Bar Item:**
- Icon + text format: "🔄 Syncing..." | "✓ Synced 2m ago" | "⏸ Auto-sync paused" | "⚠ Conflicts" | "⚠ Error"
- Clicking opens settings panel
- Minimal, non-intrusive design

**Sync Preview Modal:**
- Shows before sync execution
- Header: "Ready to sync" with summary: "↑ 5 uploads, ↓ 3 downloads, ⚠ 2 conflicts"
- Expandable sections:
  - "↑ Files to upload (5)" → click to expand file list
  - "↓ Files to download (3)" → click to expand file list
  - "⚠ Conflicts (2)" → click to expand, shows resolution UI
  - "ℹ Excluded (12)" → collapsed by default
- Buttons: [Cancel] [Proceed]
- If conflicts exist, "Proceed" opens conflict resolution modal first

**Conflict Resolution Modal:**
- Lists each conflict with file path, local mtime, remote mtime
- For each conflict, radio buttons: [ ] Keep Local  [ ] Keep Remote  [x] Keep Newer  [ ] Keep Both
- "Keep Newer" selected by default
- Must resolve all conflicts to enable "Continue" button
- Buttons: [Cancel] [Continue with resolutions]

**Progress Indicator:**
- Modal overlay during sync operations
- Shows: progress bar, file count (X/Y), current file name, percentage
- "Cancel" button to abort sync
- Auto-closes on completion or after 3 seconds of success notification

**Notifications:**
- Success: "✓ Synced: 5 uploaded, 3 downloaded"
- Conflict during auto-sync: "⚠ Auto-sync paused - conflicts need resolution. Click to resolve."
- Error: "⚠ Sync failed - Check credentials in settings" (with Retry button)
- Non-intrusive (toast-style), auto-dismiss after 5 seconds

### Existing Components to Reuse

- Obsidian's `Setting` component for settings panel
- Obsidian's `Notice` component for notifications
- Obsidian's `Modal` component for progress indicator and confirmations
- Obsidian's file event listeners (`vault.on('create' | 'modify' | 'delete' | 'rename')`)
- Obsidian's data storage API (`saveData`, `loadData`) for credentials and metadata

## Technical Considerations

### S3 SDK Integration

**Library:** `@aws-sdk/client-s3` (AWS SDK for JavaScript v3)

**Configuration:**
```typescript
import { S3Client } from '@aws-sdk/client-s3';

const s3Client = new S3Client({
  endpoint: 'https://qstorage.quilibrium.com',
  region: 'q-world-1',
  credentials: {
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
  },
  // QStorage uses AWS Signature V4 (default)
});
```

**Key Operations:**
- `PutObjectCommand` - Upload single file
- `CreateMultipartUploadCommand`, `UploadPartCommand`, `CompleteMultipartUploadCommand` - Large file uploads
- `GetObjectCommand` - Download file
- `DeleteObjectCommand` - Delete file
- `ListObjectsV2Command` - List all files in bucket (for download/restore)

### File Change Detection

**Approach:**
1. Listen to Obsidian vault events: `create`, `modify`, `delete`, `rename`
2. Debounce events (3 seconds of inactivity)
3. Compare file hash (MD5) + mtime vs. sync metadata
4. Only sync if hash differs or mtime is newer

**Metadata Schema:**
```typescript
interface SyncState {
  files: {
    [path: string]: {
      hash: string;         // MD5 hash of file content
      localMtime: number;   // Local file modification timestamp
      remoteMtime: number;  // Remote file modification timestamp (from S3 metadata)
      syncedAt: number;     // Timestamp of last successful sync
      size: number;         // File size in bytes
    }
  };
  lastFullSync: number;   // Timestamp of last full sync
  version: string;        // Metadata schema version (e.g., "1.0.0")
}
```

**Sync Decision Logic:**
```typescript
// For each file, determine action based on timestamps
if (!localExists && remoteExists) {
  action = "download";  // New remote file
} else if (localExists && !remoteExists) {
  action = "upload";    // New local file
} else if (localMtime > metadata.syncedAt && remoteMtime > metadata.syncedAt) {
  action = "conflict";  // Both changed since last sync
} else if (localMtime > remoteMtime) {
  action = "upload";    // Local is newer
} else if (remoteMtime > localMtime) {
  action = "download";  // Remote is newer
} else {
  action = "skip";      // Already in sync
}
```

### Multipart Upload Threshold

- Files < 50MB: Use `PutObjectCommand` (single upload)
- Files ≥ 50MB: Use multipart upload (5MB parts)
- Multipart upload required for mobile reliability (large files)

### Performance Considerations

- **Concurrent uploads:** Limit to 3 concurrent uploads to avoid overwhelming network
- **Debouncing:** 3-second debounce for rapid file edits (e.g., typing in note)
- **Incremental sync:** Only sync changed files based on hash comparison
- **Background processing:** Use async/await, don't block Obsidian UI thread

### Error Handling Strategy

**Transient Errors (retry):**
- Network timeout
- Connection refused
- 5xx server errors
- 429 rate limiting

**Permanent Errors (don't retry, show message):**
- 401/403 authentication errors
- 404 bucket not found
- 400 invalid request

**Retry Logic:**
- 3 retry attempts
- Exponential backoff: 1s, 2s, 4s
- After 3 failures, show error notification with "Retry" button

### Platform Compatibility

**Desktop (Windows, macOS, Linux):**
- Use Node.js APIs available in Obsidian's Electron environment
- File system access via Obsidian's `Vault` API

**Mobile (iOS, Android):**
- Obsidian mobile uses WebView, not full Node.js
- AWS SDK v3 works in browser environment
- Test multipart uploads on mobile (large files may struggle per PDF notes)
- May need mobile-specific adjustments in future phases

### Security Considerations

**Credential Storage:**
- Store in Obsidian's encrypted data storage (`plugin.saveData()`)
- Never log credentials to console
- Never include credentials in error messages

**Data Privacy:**
- QStorage handles encryption at rest and in transit (protocol-level)
- No additional client-side encryption in Phase 1
- All buckets private by default (no public access)

**Access Control:**
- Plugin requires QStorage credentials with bucket read/write permissions
- Recommend least-privilege: create dedicated bucket for Obsidian sync
- Do not share credentials across devices (each device should have own access key)

## Success Metrics

**Phase 1 Success Criteria:**
- Users can successfully upload entire vault to QStorage (100+ files)
- Users can restore vault on new device from QStorage
- Auto-sync triggers within 5 seconds of file change
- Sync completes in under 30 seconds for 10-file change batch
- Error rate < 1% for sync operations (excluding user credential errors)
- Zero data loss in sync operations
- Plugin works on desktop (Windows, macOS, Linux)
- Plugin tested and functional on mobile (iOS/Android)

**User Experience Metrics:**
- Time to configure plugin < 5 minutes for new user
- Clear error messages reduce support queries
- Status indicator always reflects current state accurately
- No Obsidian UI freezes or lag during sync

**Technical Metrics:**
- Incremental sync reduces bandwidth by 90%+ vs full sync
- Multipart upload handles files up to 1GB successfully
- Metadata file size stays under 1MB for 10,000-file vaults
- Memory usage stays under 100MB during sync

## Decisions Made

Based on user feedback, the following decisions have been finalized:

1. **No file size limits** - No enforcement of maximum file size (even on mobile) for Phase 1
2. **Sync metadata backup** - YES, upload `.sync-metadata.json` to QStorage after each sync for recovery
3. **File exclusions** - Provide exclude patterns feature with sensible defaults (workspace.json, .trash)
4. **Delete handling** - No confirmation for deletions. Files moved to .trash are treated as deleted and removed from QStorage immediately.
5. **Smart bidirectional sync** - Always compare timestamps, newer file wins (no manual direction selection)
6. **Conflict resolution** - User must resolve conflicts with options: Keep Local, Keep Remote, Keep Newer, Keep Both
7. **Object metadata** - YES, store file mtime in S3 object metadata (`x-amz-meta-mtime`)
8. **Bucket creation** - NO, bucket must be created manually in QConsole before plugin setup

## QStorage API Test Results (2026-02-12)

**All tests passed! ✅**

### Verified Features:
1. ✅ **Custom Metadata Support** - `x-amz-meta-mtime` fully supported
2. ✅ **HeadObject** - Can retrieve metadata without downloading file
3. ✅ **Multipart Upload** - Large files (10MB+) work perfectly with 5MB parts
4. ✅ **Rate Limiting** - No rate limiting detected at 4.5 req/s (50 requests tested)
5. ✅ **Path-Style URLs Required** - Must use `forcePathStyle: true` in S3Client config

### Critical Configuration:
```typescript
const s3Client = new S3Client({
  endpoint: 'https://qstorage.quilibrium.com',
  region: 'q-world-1',
  forcePathStyle: true,  // REQUIRED for QStorage
  credentials: {
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
  },
});
```

## Open Questions (All Resolved)

1. ~~**Rate limiting:**~~ ✅ **RESOLVED** - No rate limiting detected at 4.5 req/s
   - No client-side throttling needed for Phase 1
   - May implement rate limiting in Phase 2 if needed

2. ~~**S3 metadata compatibility:**~~ ✅ **RESOLVED** - Custom metadata FULLY SUPPORTED
   - `x-amz-meta-mtime` works perfectly
   - No fallback needed - can use S3 metadata as designed

3. ~~**Multipart upload parts size:**~~ ✅ **RESOLVED** - 5MB parts confirmed working
   - Tested with 10MB file successfully
   - AWS default (5MB) is optimal

4. **Auto-sync default state:** Disabled by default for safety (user must opt-in)
   - **Status:** Design decision confirmed

---

**Created:** 2026-02-12
**Last Updated:** 2026-02-12 (Clarifications: removed Account ID, added Force Full Sync US-012, added Bucket Prefix Migration US-013, clarified deletion behavior for .trash files, added metadata size note)
**Status:** ✅ **Validated & Ready for Implementation** (QStorage API tested and confirmed)
**Phase:** Phase 1 - Smart bidirectional sync with manual control and conflict resolution
**Next Phase:** Phase 2 - Enhanced features (version history, advanced conflict resolution, mobile optimizations)
