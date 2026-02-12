# Requirements: Obsidian QStorage Sync Plugin

**Defined:** 2026-02-12
**Core Value:** Users can reliably sync their Obsidian vault across devices using QStorage, with full visibility and control over what gets synced

## v1 Requirements

Requirements for initial release. Each maps to roadmap phases.

### Configuration & Setup

- [ ] **CONF-01**: User can enter QStorage credentials (Access Key ID, Secret Access Key, Bucket Name) in settings panel
- [ ] **CONF-02**: Settings show QStorage endpoint and region as read-only info
- [ ] **CONF-03**: User can enter optional bucket prefix for organizing multiple vaults in one bucket
- [ ] **CONF-04**: User can click "Test Connection" to validate credentials and bucket access via S3 ListObjectsV2
- [ ] **CONF-05**: Test Connection shows specific success/failure messages (invalid credentials, bucket not found, network error)
- [ ] **CONF-06**: Settings include "Getting Started" section with links to QConsole and documentation
- [ ] **CONF-07**: Credentials are stored securely via Obsidian's saveData API
- [ ] **CONF-08**: All settings persist across Obsidian restarts

### Sync Logic

- [ ] **SYNC-01**: Plugin compares local file mtime vs remote file mtime (from S3 object metadata) to determine sync direction
- [ ] **SYNC-02**: File queued for upload if local mtime is newer than remote mtime
- [ ] **SYNC-03**: File queued for download if remote mtime is newer than local mtime
- [ ] **SYNC-04**: File marked as conflict if both local and remote changed since last sync
- [ ] **SYNC-05**: New local files (no sync metadata) queued for upload
- [ ] **SYNC-06**: New remote files (not in local vault) queued for download
- [ ] **SYNC-07**: Deleted local files (exist in sync metadata but not locally) trigger remote deletion
- [ ] **SYNC-08**: File renames handled as delete old key + upload new key
- [ ] **SYNC-09**: Plugin stores file mtime in S3 object metadata on upload (`x-amz-meta-mtime`)
- [ ] **SYNC-10**: Plugin retrieves remote mtime from S3 object metadata via HeadObject or ListObjectsV2
- [ ] **SYNC-11**: Files < 50MB uploaded via S3 PutObject
- [ ] **SYNC-12**: Files >= 50MB uploaded via S3 multipart upload (5MB parts)
- [ ] **SYNC-13**: File's relative vault path used as S3 object key, with bucket prefix prepended if configured
- [ ] **SYNC-14**: Concurrent uploads limited to 3 to avoid overwhelming network

### Manual Sync

- [ ] **MSYN-01**: "Sync Now" button available in settings panel and status bar
- [ ] **MSYN-02**: Clicking Sync Now triggers sync analysis (compare all local vs remote files)
- [ ] **MSYN-03**: Sync preview modal shows before any changes: uploads count, downloads count, conflicts count, unchanged count
- [ ] **MSYN-04**: User can expand each section to see individual file paths
- [ ] **MSYN-05**: Preview shows summary line: "X uploads, Y downloads, Z conflicts"
- [ ] **MSYN-06**: "Proceed" button executes sync, "Cancel" aborts
- [ ] **MSYN-07**: Progress indicator during sync shows files processed / total and current file
- [ ] **MSYN-08**: Success notification shows: "Synced: X uploaded, Y downloaded"
- [ ] **MSYN-09**: Sync preview shows excluded file count (collapsed)

### Conflict Resolution

- [ ] **CONF-R01**: Conflict detected when both local and remote mtime are newer than last sync timestamp
- [ ] **CONF-R02**: Sync preview shows conflicts section with count
- [ ] **CONF-R03**: Clicking Proceed with unresolved conflicts opens conflict resolution modal
- [ ] **CONF-R04**: Conflict modal shows each conflict with file path, local mtime, remote mtime
- [ ] **CONF-R05**: Resolution options per conflict: Keep Local, Keep Remote, Keep Newer (default), Keep Both
- [ ] **CONF-R06**: "Keep Newer" compares mtimes and chooses newer automatically
- [ ] **CONF-R07**: "Keep Both" creates conflict copy: `filename-conflict-YYYY-MM-DDTHH-MM-SS.ext`
- [ ] **CONF-R08**: All conflicts must be resolved before sync proceeds
- [ ] **CONF-R09**: Resolved actions applied during sync execution

### Auto-Sync

- [ ] **AUTO-01**: Settings include toggle "Enable automatic sync on file change" (disabled by default)
- [ ] **AUTO-02**: When enabled, file create/modify/rename/delete events trigger sync
- [ ] **AUTO-03**: Debouncing: wait 3 seconds of inactivity before syncing
- [ ] **AUTO-04**: Sync triggers within 5 seconds of file change (after debounce)
- [ ] **AUTO-05**: Auto-sync skips preview modal, executes directly
- [ ] **AUTO-06**: Conflicts during auto-sync pause sync and show notification
- [ ] **AUTO-07**: Status shows "Syncing..." during auto-sync
- [ ] **AUTO-08**: Errors shown as non-intrusive notification
- [ ] **AUTO-09**: Toggle state persists across Obsidian restarts

### Pause/Resume

- [ ] **PAUS-01**: "Pause Auto-Sync" / "Resume Auto-Sync" button in settings and status bar
- [ ] **PAUS-02**: When paused, no automatic syncs occur (file events ignored)
- [ ] **PAUS-03**: Status shows "Auto-sync paused" when paused
- [ ] **PAUS-04**: Manual "Sync Now" still works when auto-sync is paused
- [ ] **PAUS-05**: Pause state persists across Obsidian restarts
- [ ] **PAUS-06**: On resume, no immediate sync of queued changes (user clicks Sync Now if wanted)

### File Exclusions

- [ ] **EXCL-01**: Settings include "Exclude Patterns" text area (one pattern per line)
- [ ] **EXCL-02**: Supports glob patterns (*.tmp, workspace.json, videos/**)
- [ ] **EXCL-03**: Default exclusions: .obsidian/workspace.json, .obsidian/workspace-mobile.json, .trash/
- [ ] **EXCL-04**: Excluded files never uploaded or downloaded during sync
- [ ] **EXCL-05**: Excluded files already in QStorage are not deleted
- [ ] **EXCL-06**: Pattern validation shows error for invalid glob syntax
- [ ] **EXCL-07**: Sync state file (sync-state.json) excluded programmatically in code

### Status Indicator

- [ ] **STAT-01**: Status bar item shows sync status icon + text
- [ ] **STAT-02**: States: "Synced" | "Syncing..." | "Paused" | "Error" | "Not configured"
- [ ] **STAT-03**: Clicking status bar item opens plugin settings
- [ ] **STAT-04**: "Synced" shows timestamp of last successful sync
- [ ] **STAT-05**: Status updates in real-time during sync operations

### Sync Metadata

- [ ] **META-01**: Sync state stored in .obsidian/plugins/qstorage-sync/sync-state.json
- [ ] **META-02**: Metadata tracks per file: path, localMtime, remoteMtime, hash (MD5), syncedAt, size
- [ ] **META-03**: .sync-metadata.json uploaded to QStorage after each sync
- [ ] **META-04**: On plugin load, download .sync-metadata.json from QStorage if local metadata missing
- [ ] **META-05**: Metadata updated only after successful sync operation
- [ ] **META-06**: Local metadata file excluded from sync (not uploaded as vault file)

### Error Handling

- [ ] **ERRH-01**: Network errors (timeout, connection refused) trigger 3 retries with exponential backoff (1s, 2s, 4s)
- [ ] **ERRH-02**: Auth errors show: "Check your credentials in settings"
- [ ] **ERRH-03**: Bucket not found shows: "Bucket '[name]' does not exist. Create it in QConsole."
- [ ] **ERRH-04**: Rate limit errors (429) wait and retry automatically
- [ ] **ERRH-05**: File-specific errors don't block other files from syncing
- [ ] **ERRH-06**: After 3 retries, error shown in notification with "Retry" button
- [ ] **ERRH-07**: All errors logged to console with full details

### Advanced

- [ ] **ADVN-01**: "Force Full Sync" button in Advanced settings section
- [ ] **ADVN-02**: Force Full Sync clears local sync metadata and re-downloads from QStorage
- [ ] **ADVN-03**: Force Full Sync shows warning confirmation before executing
- [ ] **ADVN-04**: After clearing, performs full sync analysis and shows preview as normal
- [ ] **ADVN-05**: "Migrate Files from Old Prefix" button appears when bucket prefix is changed
- [ ] **ADVN-06**: Migration copies objects from old prefix to new prefix using CopyObject
- [ ] **ADVN-07**: Migration progress indicator and success notification

## v2 Requirements

Deferred to future release. Tracked but not in current roadmap.

### Notifications

- **NOTF-01**: In-app notification center for sync events
- **NOTF-02**: Configurable notification preferences

### Optimization

- **OPTM-01**: Delta sync (only upload changed bytes)
- **OPTM-02**: Gzip compression for metadata file
- **OPTM-03**: Mobile-specific optimizations

### Versioning

- **VERS-01**: Object version history using QStorage versioning
- **VERS-02**: Restore previous file versions from version history

### Advanced Conflict Resolution

- **ACRR-01**: Smart merge for markdown files (text-level merging)
- **ACRR-02**: Automatic conflict resolution based on user-defined rules

## Out of Scope

Explicitly excluded. Documented to prevent scope creep.

| Feature | Reason |
|---------|--------|
| Client-side E2E encryption | Rely on QStorage protocol encryption |
| Multi-vault support | Single vault per plugin instance |
| Sync scheduling (hourly, daily) | Only auto-sync on change or manual |
| Soft delete / trash for remote | Deletions are immediate and permanent |
| Sync analytics / statistics | Not needed for MVP |
| File size limits | No max file size enforcement |
| Automatic bucket creation | Bucket must exist before setup |
| Multiple QStorage accounts | One account per plugin instance |
| Forking existing plugins | Building from scratch |

## Traceability

Which phases cover which requirements. Updated during roadmap creation.

| Requirement | Phase | Status |
|-------------|-------|--------|
| CONF-01 | Phase 1 | Pending |
| CONF-02 | Phase 1 | Pending |
| CONF-03 | Phase 1 | Pending |
| CONF-04 | Phase 1 | Pending |
| CONF-05 | Phase 1 | Pending |
| CONF-06 | Phase 1 | Pending |
| CONF-07 | Phase 1 | Pending |
| CONF-08 | Phase 1 | Pending |
| SYNC-01 | Phase 2 | Pending |
| SYNC-02 | Phase 2 | Pending |
| SYNC-03 | Phase 2 | Pending |
| SYNC-04 | Phase 2 | Pending |
| SYNC-05 | Phase 2 | Pending |
| SYNC-06 | Phase 2 | Pending |
| SYNC-07 | Phase 2 | Pending |
| SYNC-08 | Phase 2 | Pending |
| SYNC-09 | Phase 2 | Pending |
| SYNC-10 | Phase 2 | Pending |
| SYNC-11 | Phase 2 | Pending |
| SYNC-12 | Phase 2 | Pending |
| SYNC-13 | Phase 2 | Pending |
| SYNC-14 | Phase 2 | Pending |
| META-01 | Phase 2 | Pending |
| META-02 | Phase 2 | Pending |
| META-03 | Phase 2 | Pending |
| META-04 | Phase 2 | Pending |
| META-05 | Phase 2 | Pending |
| META-06 | Phase 2 | Pending |
| EXCL-01 | Phase 2 | Pending |
| EXCL-02 | Phase 2 | Pending |
| EXCL-03 | Phase 2 | Pending |
| EXCL-04 | Phase 2 | Pending |
| EXCL-05 | Phase 2 | Pending |
| EXCL-06 | Phase 2 | Pending |
| EXCL-07 | Phase 2 | Pending |
| MSYN-01 | Phase 3 | Pending |
| MSYN-02 | Phase 3 | Pending |
| MSYN-03 | Phase 3 | Pending |
| MSYN-04 | Phase 3 | Pending |
| MSYN-05 | Phase 3 | Pending |
| MSYN-06 | Phase 3 | Pending |
| MSYN-07 | Phase 3 | Pending |
| MSYN-08 | Phase 3 | Pending |
| MSYN-09 | Phase 3 | Pending |
| CONF-R01 | Phase 3 | Pending |
| CONF-R02 | Phase 3 | Pending |
| CONF-R03 | Phase 3 | Pending |
| CONF-R04 | Phase 3 | Pending |
| CONF-R05 | Phase 3 | Pending |
| CONF-R06 | Phase 3 | Pending |
| CONF-R07 | Phase 3 | Pending |
| CONF-R08 | Phase 3 | Pending |
| CONF-R09 | Phase 3 | Pending |
| ADVN-01 | Phase 3 | Pending |
| ADVN-02 | Phase 3 | Pending |
| ADVN-03 | Phase 3 | Pending |
| ADVN-04 | Phase 3 | Pending |
| ADVN-05 | Phase 3 | Pending |
| ADVN-06 | Phase 3 | Pending |
| ADVN-07 | Phase 3 | Pending |
| AUTO-01 | Phase 4 | Pending |
| AUTO-02 | Phase 4 | Pending |
| AUTO-03 | Phase 4 | Pending |
| AUTO-04 | Phase 4 | Pending |
| AUTO-05 | Phase 4 | Pending |
| AUTO-06 | Phase 4 | Pending |
| AUTO-07 | Phase 4 | Pending |
| AUTO-08 | Phase 4 | Pending |
| AUTO-09 | Phase 4 | Pending |
| PAUS-01 | Phase 4 | Pending |
| PAUS-02 | Phase 4 | Pending |
| PAUS-03 | Phase 4 | Pending |
| PAUS-04 | Phase 4 | Pending |
| PAUS-05 | Phase 4 | Pending |
| PAUS-06 | Phase 4 | Pending |
| STAT-01 | Phase 4 | Pending |
| STAT-02 | Phase 4 | Pending |
| STAT-03 | Phase 4 | Pending |
| STAT-04 | Phase 4 | Pending |
| STAT-05 | Phase 4 | Pending |
| ERRH-01 | Phase 4 | Pending |
| ERRH-02 | Phase 4 | Pending |
| ERRH-03 | Phase 4 | Pending |
| ERRH-04 | Phase 4 | Pending |
| ERRH-05 | Phase 4 | Pending |
| ERRH-06 | Phase 4 | Pending |
| ERRH-07 | Phase 4 | Pending |

**Coverage:**
- v1 requirements: 65 total
- Mapped to phases: 65
- Unmapped: 0

---
*Requirements defined: 2026-02-12*
*Last updated: 2026-02-12 after roadmap creation*
