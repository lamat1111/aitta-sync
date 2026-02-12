# QStorage Sync Plugin - User Guide

## Overview

QStorage Sync is an Obsidian plugin that backs up and synchronizes your vault data using Quilibrium's QStorage - a decentralized, S3-compatible object storage service. The plugin enables smart bidirectional sync across multiple devices with privacy-first, censorship-resistant storage.

**Key Features:**
- Bidirectional sync with smart timestamp comparison
- Manual or automatic syncing (your choice)
- Intelligent conflict resolution (4 options)
- File exclusion patterns (glob support)
- Large file support (multipart upload ≥50MB)
- Auto-retry on network errors
- Real-time status indicator
- Preview changes before syncing

## Getting Started

### Prerequisites

Before using the plugin, you need:
1. **Obsidian** installed (desktop or mobile)
2. **QStorage account** with credentials from [QConsole](https://console.quilibrium.com)
3. **QStorage bucket** created (bucket must exist before plugin setup)

### Installation

See [Installation & Distribution Guide](installation.md) for detailed installation instructions.

**Quick setup:**
1. Install plugin in Obsidian
2. Enable in Settings → Community plugins
3. Configure QStorage credentials in plugin settings

## Plugin Settings

Access plugin settings: **Settings → QStorage Sync**

### Connection Settings

#### Required Fields

**Access Key ID** (required)
- Your QStorage access key from QConsole
- Format: Alphanumeric string
- Security: Stored encrypted in Obsidian's data storage

**Secret Access Key** (required)
- Your QStorage secret key from QConsole
- Format: Long alphanumeric string
- Security: Never logged or displayed in error messages

**Bucket Name** (required)
- Name of your QStorage bucket
- Format: Must exist in QConsole before use
- Example: `my-obsidian-vault`

**Bucket Prefix** (optional)
- Organize multiple vaults in one bucket
- Format: Folder-like path (e.g., `vault-personal/`)
- Use case: Store multiple vaults without separate buckets
- Note: Changing prefix requires migration (see Advanced section)

#### Connection Information

**Endpoint** (read-only)
- Value: `https://qstorage.quilibrium.com`
- Purpose: QStorage API endpoint

**Region** (read-only)
- Value: `q-world-1`
- Purpose: QStorage region identifier

#### Test Connection

**Button: Test Connection**
- Validates credentials and bucket access
- Uses S3 `ListObjectsV2` to verify access
- Success message: `✓ Connected to bucket 'your-bucket' on QStorage`
- Error messages:
  - `Invalid credentials` - Check Access Key and Secret Key
  - `Bucket 'name' does not exist` - Create bucket in QConsole first
  - `Network error` - Check internet connection

### Sync Settings

#### Auto-Sync Toggle

**Enable automatic sync on file change**
- Default: **OFF** (must opt-in for safety)
- When enabled: Syncs automatically after 3 seconds of inactivity
- Debouncing: Waits for you to finish typing/editing
- Trigger time: Within 5 seconds of file change
- Behavior: Skips preview modal, syncs directly
- Conflict handling: Pauses and shows notification if conflicts detected

**When to enable:**
- You trust the sync logic
- You want seamless background syncing
- You work across multiple devices frequently

**When to keep disabled:**
- First time using the plugin (test with manual sync first)
- Working on sensitive/experimental content
- Want full control over what gets synced

#### Manual Sync Button

**Button: Sync Now**
- Always available (works even when auto-sync is paused)
- Shows preview modal before syncing
- Lets you review exactly what will change
- Safe for testing and controlled syncing

#### Pause/Resume Button

**Button: Pause Auto-Sync / Resume Auto-Sync**
- Pauses automatic syncing temporarily
- Manual "Sync Now" still works when paused
- State persists across Obsidian restarts
- Status bar shows "Auto-sync paused" when disabled

**Use cases:**
- Working offline
- Reducing bandwidth usage
- Making local-only changes temporarily

### File Exclusions

**Exclude patterns (one per line)**
- Supports glob patterns
- One pattern per line
- Case-sensitive matching

#### Default Exclusions (Pre-filled)

```
.obsidian/workspace.json
.obsidian/workspace-mobile.json
.trash/
```

**Why these defaults:**
- `workspace.json` - Layout state (local only, device-specific)
- `workspace-mobile.json` - Mobile layout (device-specific)
- `.trash/` - Deleted files (treated as deleted, removed from QStorage)

#### Custom Exclusion Examples

```
*.tmp                    # Exclude all temporary files
attachments/videos/**    # Exclude entire video folder
private-notes/**         # Keep folder local only
*.log                    # Exclude log files
drafts/*.md              # Exclude drafts folder
```

**Pattern syntax:**
- `*` - Matches any characters (except `/`)
- `**` - Matches any characters (including `/`)
- `?` - Matches single character
- `[abc]` - Matches characters in set

**Important notes:**
- Excluded files are **never** uploaded to QStorage
- Excluded files already in QStorage are **not** deleted
- Excluded files are **not** downloaded during sync
- Files in `.trash/` are **excluded** but trigger remote deletion
- Sync state file (internal) is excluded programmatically

### Advanced Settings

#### Force Full Sync

**Button: Force Full Sync**
- Re-analyzes all files from scratch
- Clears local sync metadata
- Re-downloads metadata from QStorage (if exists)
- Shows sync preview as normal

**When to use:**
- Persistent sync issues
- Corrupted metadata
- After manual QStorage changes
- Troubleshooting sync behavior

**What happens:**
1. Clears `.obsidian/plugins/qstorage-sync/sync-state.json`
2. Downloads `.sync-metadata.json` from QStorage (if available)
3. Compares all vault files vs QStorage
4. Shows preview modal
5. You decide whether to proceed

**Warning:** Shows preview before applying changes - safe to use.

#### Migrate Files from Old Prefix

**Button: Migrate Files from Old Prefix**
- Only visible after changing bucket prefix
- Copies files from old prefix to new prefix in QStorage
- Optional: Delete old files after migration

**Migration process:**
1. Lists all objects under old prefix
2. Copies each object to new prefix using S3 `CopyObject`
3. Updates local sync metadata with new paths
4. Optionally deletes old objects (checkbox option)

**Progress indicator:**
- Shows: "Migrating X/Y files..."
- Cancellable during operation

**Error handling:**
- Failed migrations logged
- Successful migrations preserved
- Partial success possible

**When to use:**
- Reorganizing vault storage
- Consolidating multiple buckets
- Changing naming conventions

## How Sync Works

### Smart Bidirectional Sync

The plugin uses intelligent timestamp comparison to determine sync direction automatically.

#### Sync Decision Logic

For each file, the plugin:

1. **Compares timestamps:**
   - Local file modification time (`mtime`)
   - Remote file modification time (stored in S3 object metadata)
   - Last successful sync timestamp

2. **Determines action:**

| Condition | Action |
|-----------|--------|
| Local newer than remote | Upload to QStorage |
| Remote newer than local | Download to local |
| Both changed since last sync | Mark as conflict |
| Timestamps match | Skip (already synced) |
| File only exists locally | Upload (new file) |
| File only exists remotely | Download (new file) |
| File deleted locally | Delete from QStorage |
| File deleted remotely | Delete locally |

3. **Stores metadata:**
   - Uploads file `mtime` to S3 object metadata (`x-amz-meta-mtime`)
   - Tracks sync state locally in `sync-state.json`
   - Backs up metadata to QStorage as `.sync-metadata.json`

#### Metadata Tracking

**Local metadata** (`.obsidian/plugins/qstorage-sync/sync-state.json`):
```json
{
  "files": {
    "notes/example.md": {
      "localMtime": 1707753600000,
      "remoteMtime": 1707753600000,
      "syncedAt": 1707753600000,
      "size": 1234,
      "hash": ""
    }
  },
  "lastSyncedAt": 1707753600000,
  "version": "1.0.0"
}
```

**Remote metadata** (`.sync-metadata.json` in QStorage):
- Backup of local metadata
- Used for recovery and new device setup
- Uploaded after each successful sync

### Manual Sync Flow

#### Step 1: Trigger Sync

Click **"Sync Now"** button in:
- Plugin settings
- Status bar (bottom-right)
- Ribbon icon (left sidebar)

#### Step 2: Sync Analysis

Plugin analyzes vault:
- Scans all local files
- Lists all remote files in QStorage
- Compares timestamps and metadata
- Categorizes files: upload, download, conflict, unchanged

**Processing time:** Usually < 5 seconds for 1,000 files

#### Step 3: Sync Preview Modal

```
┌─────────────────────────────────────────┐
│ Ready to sync                            │
│ ↑ 5 uploads, ↓ 3 downloads, ⚠ 2 conflicts│
├─────────────────────────────────────────┤
│ ↑ Files to upload (5) [Expand ▼]        │
│ ↓ Files to download (3) [Expand ▼]      │
│ ⚠ Conflicts (2) [Expand ▼]              │
│ ℹ Excluded (12) [Collapsed]              │
│                                          │
│ [Cancel]  [Proceed]                      │
└─────────────────────────────────────────┘
```

**What you see:**
- Summary counts for each category
- Expandable sections to view file paths
- Excluded file count (collapsed by default)
- Cancel or Proceed buttons

**Actions:**
- **Expand sections** - Click to see individual file paths
- **Cancel** - Abort sync, no changes made
- **Proceed** - Continue to conflict resolution (if conflicts) or execute sync

#### Step 4: Conflict Resolution (if needed)

If conflicts exist, clicking "Proceed" opens:

```
┌─────────────────────────────────────────┐
│ Resolve Conflicts                        │
├─────────────────────────────────────────┤
│ notes/shared-note.md                     │
│   Local:  Modified 2 hours ago           │
│   Remote: Modified 30 minutes ago        │
│                                          │
│   ◉ Keep Newer (Recommended)             │
│   ○ Keep Local                           │
│   ○ Keep Remote                          │
│   ○ Keep Both                            │
└─────────────────────────────────────────┘
```

**Conflict Resolution Options:**

**Keep Newer** (Default - Recommended)
- Automatically selects the version with latest timestamp
- Safest option for most cases
- Ensures most recent work is preserved

**Keep Local**
- Uploads your local version to QStorage
- Overwrites remote version
- Use when: Local changes are correct, remote is outdated

**Keep Remote**
- Downloads remote version to local
- Overwrites local version
- Use when: Remote is correct, local is outdated/corrupted

**Keep Both**
- Creates conflict copy of remote version
- Local version becomes "main" version
- Conflict copy named: `filename-conflict-YYYY-MM-DDTHH-MM-SS.md`
- Both files synced to all devices
- Use when: Both versions have valuable content

**Must resolve ALL conflicts** before sync proceeds.

#### Step 5: Sync Progress

```
┌─────────────────────────────────────────┐
│ Syncing...                               │
│                                          │
│ ████████████░░░░░░░░░  60% (6/10)        │
│                                          │
│ Uploading: notes/big-file.md             │
│                                          │
│ [Cancel]                                 │
└─────────────────────────────────────────┘
```

**What you see:**
- Progress bar (percentage)
- File count (completed / total)
- Current file being processed
- Cancel button (aborts remaining operations)

**Operations:**
- Uploads (concurrency limit: 3 simultaneous)
- Downloads (concurrency limit: 3 simultaneous)
- Deletions (sequential, fast)

**Error handling:**
- File-specific errors don't block other files
- Network errors retry automatically (3 attempts)
- Failed files listed in final summary

#### Step 6: Completion

**Success notification:**
```
✓ Synced: 5 uploaded, 3 downloaded
```

**Error notification:**
```
⚠ Sync completed with errors:
  - notes/file.md: Network timeout (retried 3 times)
[View Details]
```

**Metadata update:**
- Local `sync-state.json` updated
- Remote `.sync-metadata.json` uploaded to QStorage
- Status bar shows "Synced ✓" with timestamp

### Auto-Sync Flow

**How it works:**

1. **File change detected**
   - You save a file in Obsidian
   - Plugin receives vault event (`create`, `modify`, `delete`, `rename`)

2. **Debouncing (3 seconds)**
   - Plugin waits for more changes
   - Timer resets if you make another change
   - Prevents rapid successive syncs while typing

3. **Trigger sync (within 5 seconds)**
   - After 3 seconds of inactivity
   - No preview modal (syncs directly)
   - Status bar shows "Syncing..."

4. **Conflict handling**
   - If conflicts detected: Auto-sync pauses
   - Notification: `⚠ Auto-sync paused - conflicts need resolution`
   - Click notification to resolve conflicts
   - After resolving, click "Sync Now" to continue

5. **Completion**
   - Status bar shows "Synced ✓"
   - Notification (optional): `✓ Synced: X uploaded, Y downloaded`

**Auto-sync behavior:**
- **Respects pause state** - No syncing when paused
- **Respects exclusions** - Excluded files don't trigger sync
- **Non-intrusive** - Background operation, minimal UI
- **Error handling** - Shows notification on failure, doesn't block work

## Status Bar Indicator

**Location:** Bottom-right corner of Obsidian

**States:**

| Display | Meaning |
|---------|---------|
| `Synced ✓ (2m ago)` | Everything up to date |
| `Syncing...` | Sync in progress (spinner animation) |
| `Auto-sync paused` | Auto-sync temporarily disabled |
| `⚠ Conflicts need resolution` | Conflicts detected, waiting for resolution |
| `⚠ Error` | Sync failed (click for details) |
| `Not configured` | Credentials not set up yet |

**Click status bar** → Opens plugin settings

## Ribbon Icon

**Location:** Left sidebar (optional)

**Actions:**
- **Click icon** → Opens sync preview modal (same as "Sync Now")
- **Visual feedback** → Spinner animation during sync

**Enable/disable:** Settings → Appearance → Show ribbon icon

## Error Handling

### Automatic Retry

**Transient errors** (automatically retried 3 times):
- Network timeout
- Connection refused
- 5xx server errors
- 429 rate limiting

**Retry strategy:**
- Exponential backoff: 1s, 2s, 4s
- After 3 failures: Show error notification with "Retry" button
- File-specific retries: Failed file doesn't block other files

### Error Messages

**Clear, actionable messages:**

| Error | Message | Action |
|-------|---------|--------|
| Invalid credentials | "Check your credentials in settings" | Verify Access Key and Secret Key in QConsole |
| Bucket not found | "Bucket 'name' does not exist. Create it in QConsole." | Create bucket before plugin setup |
| Network error | "Network connection failed. Check internet." | Verify internet connection, retry |
| Rate limit | "Too many requests. Retrying..." | Automatic retry with delay |
| File permission | "Cannot read file 'path'. Check permissions." | Verify file is accessible in Obsidian |

### Error Recovery

**Partial sync success:**
- Successful operations preserved
- Failed operations listed in error summary
- Metadata updated only for successful operations
- Can retry failed files separately

**Metadata corruption:**
- Use "Force Full Sync" to rebuild metadata
- Re-downloads `.sync-metadata.json` from QStorage
- Compares all files from scratch

**Network instability:**
- Auto-retry handles most transient failures
- Manual "Sync Now" retries failed operations
- Pause auto-sync during unstable connection

## Typical Workflows

### Workflow 1: Initial Vault Backup

**Goal:** Back up existing vault to QStorage

**Steps:**
1. Install and enable plugin
2. Enter QStorage credentials in settings
3. Click "Test Connection" to verify
4. Click "Sync Now"
5. Review preview (likely all uploads for first sync)
6. Click "Proceed"
7. Wait for upload to complete (progress bar shows status)
8. Done! Your vault is now backed up

**Typical sync times:**
- 100 files: ~30 seconds
- 1,000 files: ~5 minutes
- 10,000 files: ~30 minutes

**Tips:**
- Exclude large media folders if not needed
- Use bucket prefix for organization
- Verify status bar shows "Synced ✓"

### Workflow 2: Sync to New Device

**Goal:** Download entire vault to new device

**Steps:**
1. Install Obsidian on new device
2. Create new empty vault
3. Install QStorage Sync plugin
4. Enter **same** QStorage credentials (Access Key, Secret Key, Bucket Name)
5. Click "Sync Now"
6. Preview shows all downloads (entire vault)
7. Click "Proceed"
8. Wait for download to complete
9. Done! Your entire vault is now on the new device

**Important:**
- Use exact same bucket name and prefix
- Plugin downloads `.sync-metadata.json` first
- All files downloaded in sync state

### Workflow 3: Daily Multi-Device Use

**Goal:** Seamless sync across laptop, desktop, and mobile

**Setup (once per device):**
1. Enable "Auto Sync on File Change" in settings
2. Verify status bar shows "Synced ✓"

**Daily workflow:**
1. Work normally in Obsidian on any device
2. Plugin syncs automatically in background (3s debounce)
3. Switch to another device
4. Plugin auto-syncs latest changes (or click "Sync Now" for immediate sync)
5. All devices stay synchronized automatically

**Conflict handling:**
- If you edit the same file on 2 devices before syncing
- Plugin detects conflict and shows notification
- Resolve conflict (usually "Keep Newer")
- Continue working

**Tips:**
- Always wait for "Synced ✓" before closing Obsidian
- Click "Sync Now" when switching devices for immediate sync
- Use conflict copies ("Keep Both") if unsure which version to keep

### Workflow 4: Working Offline

**Goal:** Work offline, sync when back online

**Steps:**
1. **Before going offline:** Click "Sync Now" to sync latest changes
2. **While offline:** Work normally, auto-sync will fail silently
3. **Back online:** Plugin auto-syncs when connection restored
4. Resolve any conflicts from offline changes
5. Done! Offline work synced

**Tips:**
- Pause auto-sync while offline to avoid error notifications
- Resume auto-sync when back online
- Manual "Sync Now" syncs all offline changes at once

### Workflow 5: Selective File Exclusion

**Goal:** Keep certain files local-only

**Example:** Exclude large video folder and private notes

**Steps:**
1. Go to Settings → QStorage Sync → File Exclusions
2. Add exclusion patterns:
   ```
   attachments/videos/**
   private-notes/**
   *.tmp
   ```
3. Save settings
4. Click "Sync Now" to test
5. Preview shows excluded files in collapsed "Excluded (X)" section
6. Done! Excluded files stay local

**Important:**
- Excluded files already in QStorage are **not** deleted
- To remove excluded files from QStorage: Delete them in QConsole manually
- Exclusions apply to both upload and download

## File Size and Performance

### Large File Support

**Multipart upload (automatic for files ≥50MB):**
- Files uploaded in 5MB chunks
- More reliable for large files
- Supports mobile upload
- Tested up to 1GB files

**Small files (<50MB):**
- Single `PutObject` operation
- Faster for small files
- Concurrent uploads (limit: 3)

### Performance Characteristics

**Sync speed factors:**
- Network bandwidth (primary factor)
- Number of files changed
- File sizes
- QStorage server load

**Typical sync times:**
- 10 files (average 100KB each): ~5 seconds
- 100 files: ~30 seconds
- 1,000 files (first sync): ~5 minutes

**Optimization tips:**
- Exclude large media folders not needed on all devices
- Use selective sync via exclusion patterns
- Manual sync during stable internet connection
- Pause auto-sync during bandwidth-limited scenarios

### Concurrency Limits

**Upload concurrency:** 3 simultaneous files
- Prevents network overload
- Balances speed vs stability

**Download concurrency:** 3 simultaneous files
- Optimized for most networks
- Adjusts automatically if errors occur

**Deletions:** Sequential (fast, no concurrency needed)

## Platform Support

### Desktop (Windows, macOS, Linux)

**Fully supported:**
- All features work
- File system access via Obsidian Vault API
- Native Node.js environment
- Full AWS SDK support

**Tested on:**
- Windows 10+
- macOS 12+
- Linux (Ubuntu 20.04+)

### Mobile (iOS, Android)

**Status:** Should work, but **not extensively tested**

**Expected to work:**
- Manual sync
- Auto-sync
- File exclusions
- Conflict resolution
- Large file uploads (multipart tested but may be slower)

**Known considerations:**
- WebView environment (not full Node.js)
- AWS SDK v3 works in browser environment
- Multipart upload may be slower on mobile networks
- Background sync may be limited by OS

**Recommendation:**
- Test with small vault first
- Use manual sync on mobile for better control
- Exclude very large files from mobile sync

## Troubleshooting

### Plugin Not Showing Up

**Symptoms:** Plugin doesn't appear in Community plugins list

**Solutions:**
1. Verify plugin folder exists: `.obsidian/plugins/obsidian-qstorage-sync/`
2. Check required files present: `main.js`, `manifest.json`, `styles.css`
3. Restart Obsidian completely
4. Check Obsidian version: Requires v1.0.0+ (see `manifest.json`)

### Plugin Crashes on Enable

**Symptoms:** Plugin fails to enable, Obsidian shows error

**Solutions:**
1. Open Developer Console: `Ctrl+Shift+I` (Windows/Linux) or `Cmd+Option+I` (Mac)
2. Check Console tab for error messages
3. Common issues:
   - `main.js` corrupted or incomplete (re-install plugin)
   - Incompatible Obsidian version (update Obsidian)
   - Conflicting plugin (disable other sync plugins)
4. Report error to plugin developer with console output

### Sync Not Working

**Symptoms:** Click "Sync Now", nothing happens or errors

**Solutions:**
1. **Test Connection first:** Click "Test Connection" in settings
2. **Check credentials:** Verify Access Key, Secret Key, Bucket Name
3. **Check bucket exists:** Create bucket in QConsole if needed
4. **Check network:** Verify internet connection
5. **Check error messages:** Status bar shows specific error
6. **Force Full Sync:** Clear metadata and retry
7. **Check console:** `Ctrl+Shift+I` → Console tab for details

### Files Not Syncing

**Symptoms:** Some files not uploading or downloading

**Solutions:**
1. **Check exclusions:** File might match exclusion pattern
2. **Check file permissions:** Verify file is accessible in Obsidian
3. **Check file size:** Very large files may timeout (retry)
4. **Check timestamps:** Files with matching timestamps skipped
5. **Force Full Sync:** Re-analyze all files
6. **Check console:** Errors logged for specific files

### Conflicts Not Resolving

**Symptoms:** Conflicts keep appearing for same files

**Solutions:**
1. **Check timestamps:** System clock synchronized on all devices?
2. **Check auto-sync:** Disable auto-sync temporarily on one device
3. **Manual resolution:** Use "Keep Both", rename/delete duplicate
4. **Force Full Sync:** Reset sync state on all devices
5. **Check file changes:** File actually being edited on multiple devices?

### Status Bar Not Updating

**Symptoms:** Status bar stuck on "Syncing..." or not changing

**Solutions:**
1. **Restart Obsidian:** Status bar refreshes on restart
2. **Click status bar:** Opens settings, may trigger refresh
3. **Reload plugins:** Settings → Community plugins → Reload
4. **Check console:** Error may have occurred silently
5. **Force Full Sync:** Reset sync state

### Slow Sync Performance

**Symptoms:** Sync takes very long time

**Solutions:**
1. **Check network:** Slow internet connection
2. **Check file sizes:** Large files take longer
3. **Exclude large files:** Add exclusion patterns for media
4. **QStorage server load:** May be slower during peak times
5. **Check vault size:** 10,000+ files will be slower

### Metadata Corruption

**Symptoms:** Persistent sync errors, inconsistent state

**Solutions:**
1. **Force Full Sync:** Clears and rebuilds metadata
2. **Check `.sync-metadata.json` in QStorage:** Download manually, verify format
3. **Delete local metadata:** `.obsidian/plugins/qstorage-sync/sync-state.json`
4. **Restart Obsidian:** Triggers metadata rebuild
5. **Last resort:** Delete `.sync-metadata.json` from QStorage, Force Full Sync on one device, let other devices download

## Security & Privacy

### Credential Storage

**How credentials are stored:**
- Encrypted via Obsidian's data storage API
- Stored in: `.obsidian/plugins/qstorage-sync/data.json`
- Never logged to console or error messages
- Not included in sync operations

**Best practices:**
- Use dedicated QStorage credentials for Obsidian (not shared)
- Rotate credentials periodically
- Revoke old credentials in QConsole when changing devices

### Data Encryption

**QStorage encryption (protocol-level):**
- Files encrypted at rest on QStorage servers
- Encryption handled transparently by QStorage
- Plugin sees plaintext (QStorage decrypts for authenticated users)

**No additional client-side encryption in v1.0:**
- Rely on QStorage's protocol-level encryption
- Future versions may add optional E2E encryption
- All traffic uses HTTPS (encrypted in transit)

### Data Privacy

**What gets synced:**
- Your vault files (notes, attachments, etc.)
- File metadata (modification times, sizes)
- Sync state metadata (timestamps, file paths)

**What does NOT get synced:**
- Plugin credentials (local only)
- Obsidian settings (unless you include them)
- System files or OS data
- Other Obsidian vaults

**QStorage privacy:**
- Decentralized storage (no single point of control)
- Protocol-level encryption (encrypted at rest)
- Private buckets (not publicly accessible)
- You control your data (delete anytime)

### Access Control

**Bucket permissions:**
- Plugin requires read/write access to configured bucket
- Recommend: Create dedicated bucket for Obsidian
- Do not share bucket with other applications
- Use least-privilege credentials (bucket-specific access)

**Multi-user scenarios:**
- Each user should have own QStorage credentials
- Sharing bucket = sharing vault (collaborative)
- No user-level permissions within plugin
- Conflicts resolved per-device, not per-user

## Known Limitations (v1.0)

### Not Included in v1.0

**Version history:**
- Cannot restore old versions of files
- Only current version stored in QStorage
- Deleted files are permanently deleted (no recovery)

**Smart text-level merge:**
- Conflicts require manual resolution
- No automatic line-level merging
- "Keep Both" creates separate files

**Delta sync:**
- Entire files uploaded/downloaded (not just changes)
- Inefficient for large files with small edits

**Compression:**
- Files uploaded as-is (no compression)

**Selective sync:**
- Cannot choose specific folders to sync
- Only exclusion patterns supported

**Multi-vault:**
- Plugin syncs one vault per installation
- Use bucket prefixes for multiple vaults

**Sync scheduling:**
- No hourly/daily sync options
- Only manual or on-file-change

**Soft delete:**
- Deletions are immediate and permanent
- No trash or soft-delete feature

### Current Limitations

**Metadata file size:**
- For 10,000+ files: `sync-state.json` ~1.5MB
- May slow down plugin load time
- Workaround: Use exclusion patterns to reduce file count

**Mobile performance:**
- Not extensively tested on mobile
- Large file uploads may be slower
- Background sync may be limited by OS
- Recommendation: Test with small vault first

**Concurrent editing:**
- No real-time collaborative editing
- Conflicts require manual resolution
- Last-write-wins (based on timestamps)
- Not suitable for simultaneous multi-user editing

**Network dependency:**
- Requires internet connection for sync
- No offline queue for pending changes
- Offline edits synced when connection restored
- Plugin doesn't detect offline state proactively

## Getting Help

### Documentation

- **Quick Start:** [Quick Start Guide](quick-start.md)
- **Installation:** [Installation & Distribution Guide](installation.md)

### Support Channels

**For plugin issues:**
- Check troubleshooting section (above)
- Open Developer Console (`Ctrl+Shift+I`) for error details
- Report bugs with console output

**For QStorage issues:**
- QConsole: https://console.quilibrium.com
- QStorage Documentation: https://quilibrium.com/docs/qstorage

### Reporting Bugs

**Before reporting:**
1. Check troubleshooting section
2. Test with "Force Full Sync"
3. Verify credentials in QConsole
4. Check Developer Console for errors

**Include in bug report:**
1. Plugin version (from manifest.json)
2. Obsidian version
3. Operating system
4. Steps to reproduce
5. Console error output (if any)
6. Expected vs actual behavior

## Changelog

### v1.0.0 (2026-02-12)

**Initial release features:**
- Manual and automatic sync
- Smart bidirectional sync with timestamp comparison
- Conflict resolution (Keep Newer/Local/Remote/Both)
- File exclusion patterns (glob support)
- Large file support (multipart upload)
- Auto-retry on network errors
- Real-time status indicator
- Sync preview modal
- Force full sync
- Bucket prefix migration
- Desktop support (Windows, macOS, Linux)
- Mobile support (iOS, Android - not extensively tested)

**Known issues:**
- Mobile performance not fully optimized
- No version history
- No delta sync
- Metadata file size grows with vault size

---

_Last updated: 2026-02-12_
_Plugin version: 1.0.0_
