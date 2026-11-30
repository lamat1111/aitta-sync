# Aitta - User Guide

## Overview

Aitta is an Obsidian plugin that backs up and synchronizes your vault data using Quilibrium's QStorage - a decentralized, S3-compatible object storage service. The plugin enables smart bidirectional sync across multiple devices with privacy-first, censorship-resistant storage.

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
1. **Obsidian 1.11.5 or later** installed (desktop or mobile)
2. **QStorage account** with credentials from [QConsole](https://console.quilibrium.com)
3. **QStorage bucket** created (bucket must exist before plugin setup)

### Installation

See [Installation & Distribution Guide](installation.md) for detailed installation instructions.

**Quick setup:**
1. Install plugin in Obsidian
2. Enable in Settings → Community plugins
3. Enter your QStorage credentials in plugin settings and choose **Save keys**

## Plugin Settings

Access plugin settings: **Settings → Aitta Sync**

### Connection Settings

#### Required Fields

**Access Key ID** (required)
- Your QStorage access key from QConsole
- Format: Alphanumeric string
- Storage is described in [Credential Storage](#credential-storage)

**Secret Access Key** (required)
- Your QStorage secret key from QConsole
- Format: Long alphanumeric string
- Masked in settings and omitted from error messages. After entering both keys, choose **Save keys**

**Bucket name** (required)
- Name of your QStorage bucket
- Format: Must exist in QConsole before use
- Example: `my-obsidian-vault`

**Bucket prefix** (optional)
- Organize multiple vaults in one bucket
- Format: Folder-like name (e.g., `vault-personal`). A trailing `/` is added automatically
- Use case: Store multiple vaults without separate buckets
- Note: Sync history is kept per bucket and prefix. After changing the prefix, the next sync compares files from scratch; to move existing files, use migration (see Advanced section)
- Changes to the connection fields apply about a second after you stop typing, or when you leave the field

#### Connection Information

**Endpoint** (read-only)
- Value: `https://qstorage.quilibrium.com`
- Purpose: QStorage API endpoint

**Region** (read-only)
- Value: `q-world-1`
- Purpose: QStorage region identifier

#### Test connection

**Button: Test connection**
- Validates credentials and bucket access
- Uses S3 `ListObjectsV2` to verify access
- Success message: `✓ Connected to bucket 'your-bucket' on QStorage`
- Error messages:
  - `Invalid credentials` - Check Access Key and Secret Key
  - `Bucket 'name' does not exist` - Create bucket in QConsole first
  - `Network error` - Check internet connection

### Sync Settings

#### Auto-Sync Toggle

**Enable auto-sync**
- Default: **OFF** (must opt-in for safety)
- When enabled: Syncs when Obsidian starts, after file changes (3 seconds of inactivity, at most 5 seconds), and at a regular interval to pick up changes from other devices
- Interval: "Check for changes from other devices" (every minute, 5 minutes (default), 15 minutes, hour, or never)
- Behavior: Skips preview modal, syncs directly
- Safety: Pauses instead of syncing when there are conflicts, or when a sync would delete many files at once. Choose **Review sync** to review the plan. The reason remains visible across Obsidian restarts until a manual check confirms everything is up to date or a manual sync completes successfully

**When to enable:**
- You trust the sync logic
- You want seamless background syncing
- You work across multiple devices frequently

**When to keep disabled:**
- First time using the plugin (test with manual sync first)
- Working on sensitive/experimental content
- Want full control over what gets synced

#### Manual Sync Button

**Sync status** at the top of the plugin settings shows the last successful check, bucket, and prefix. Use the same bucket and prefix on all devices that sync the vault.

Choose **Sync Now** or **Review sync** to see what will change. The preview shows removals from QStorage and from this device separately, with recovery details for each. Choose **Apply sync** or **Resolve conflicts**. Each conflict shows why the versions differ and defaults to **Keep both**.

If a manual sync reports a problem, **Retry** checks again and opens a fresh preview. **Copy diagnostic report** prepares a redacted report. Check it for file paths before sharing.

#### Pause/Resume Button

**Button: Pause auto-sync / Resume auto-sync**
- Pauses automatic syncing temporarily
- Manual "Sync Now" still works when paused
- State persists across Obsidian restarts
- The settings and desktop status bar show "Auto-sync paused" after a manual pause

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
- `.trash/` - Obsidian's vault trash. Never synced. Files deleted on another device are moved here when you select Obsidian trash

Hidden files and folders (names starting with a dot) are skipped too, except `.obsidian` and the folders listed under **Also sync these hidden folders**. Obsidian itself ignores them; most are caches or tools for one computer. See [Settings, plugins and hidden folders](../README.md#settings-plugins-and-hidden-folders).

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

**Important notes:**
- Excluded files are **never** uploaded to QStorage
- Excluded files already in QStorage are **not** deleted
- Excluded files are **not** downloaded during sync
- Files in `.trash/` are **excluded**: moving a note to `.trash/` counts as deleting it
- Sync state file (internal) is excluded programmatically

### Advanced Settings

#### Force full sync

**Button: Force full sync**
- Re-analyzes all files from scratch
- Clears this device's sync history
- Shows sync preview as normal
- Never deletes or overwrites anything on its own: without history, missing files are copied over, identical files are recorded as in sync, and different versions become conflicts

**When to use:**
- Persistent sync issues
- Corrupted metadata
- After manual QStorage changes
- Troubleshooting sync behavior

**What happens:**
1. Clears `sync-state.json` in the plugin folder
2. Compares all vault files vs QStorage by modification time
3. Shows preview modal
4. You decide whether to proceed

**Warning:** Shows preview before applying changes - safe to use.

#### Migrate files from old prefix

**Button: Migrate files from old prefix**
- Only visible after changing bucket prefix
- Copies files from old prefix to new prefix in QStorage
- Old files are kept; delete them in QConsole once you are happy

**Migration process:**
1. Lists all objects under old prefix
2. Copies each object to new prefix (server-side `CopyObject`; names with accents or other non-ASCII characters are downloaded and re-uploaded, because QStorage cannot copy those server-side)
3. Keeps each file's modification time, so the next sync sees the copies as already in sync

**Progress indicator:**
- Shows: "Migrating... (X / Y)"

**Error handling:**
- Failed files are listed in the developer console
- Successful copies are kept
- The button stays available as "Retry migration" until every file is copied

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
| Local changed since last sync | Upload to QStorage |
| Remote changed since last sync | Download to local |
| No sync history yet, same content on both sides | Recorded as in sync |
| No sync history yet, different content | Mark as conflict (nothing is overwritten) |
| Both changed since last sync | Mark as conflict |
| Timestamps match | Skip (already synced) |
| File only exists locally | Upload (new file) |
| File only exists remotely | Download (new file) |
| File deleted locally, unchanged remotely | Delete from QStorage, keeping a copy according to the retention setting |
| File deleted locally, changed remotely | Download it back (the edit wins) |
| File deleted remotely, unchanged locally | Remove the local copy according to Obsidian's Deleted files setting |
| File deleted remotely, changed locally | Upload it again (the edit wins) |

**Mass-deletion guard:** when a sync would delete many files (at least 5 and a quarter of the synced files, more than 50, or everything on one side), the preview asks you to tick a confirmation box first, and auto-sync pauses instead.

**Changed during sync:** each file is re-checked right before it is written or deleted. If it changed since the analysis, it is skipped and picked up by the next sync.

**Could not be checked:** if a file's details cannot be read (local or remote), the file is left alone, listed in the preview, and Sync status reports the problem.

**Recovering deleted files**

- On this device, Obsidian's **Settings > Files and links > Deleted files** controls where synced deletions go. Recover files from the system trash or the vault's `.trash/` folder, depending on your choice. Obsidian offers the available options for each device. **Permanently delete** leaves no local trash copy.
- In QStorage, open your bucket in QConsole and look in `<prefix>.trash/` for deleted copies. New deletions go into a separate folder for each deletion, with the original path inside. **Keep deleted notes in QStorage** defaults to **30 days**, measured from when the copy was written to trash. A sync on each device checks for expired copies at most once every 24 hours. **Forever** disables automatic cleanup on this device. **Don't keep** skips making a new copy and leaves existing trash alone on this device.
- Use the same retention setting on all devices sharing the prefix. A device set to **30 days** can prune copies in that shared trash even if another device is set to **Forever**. Reserve `<prefix>.trash/` for recovery copies and keep other vault prefixes and unrelated objects outside it. Upgrade other devices before enabling cleanup on a shared prefix. Older versions can overwrite their recovery keys while cleanup is running.
- When sync keeps a copy that the restore command can open, the deletion notice names the command. On desktop or mobile, open Obsidian's command palette and choose **Aitta Sync: Restore deleted file**. Search by vault path and select the copy you want. Copies are listed newest first with their deletion times when available. If the path is in use, confirm the suggested filename to keep both files. Run **Sync Now** or let auto-sync send the restored file to your other devices.
- Legacy trash keys can be ambiguous if the original top-level folder name matches the current deletion ID format (a 13-digit timestamp, a hyphen and 32 lowercase hexadecimal characters). Obsidian's recovery command interprets that segment as a deletion ID. For those legacy files, use the full key in QConsole to confirm the original folder.

**First sync on a device:** files on both sides with the same size but different timestamps are compared byte by byte (up to 10 MB each). Larger ones, and any with different content, appear as conflicts so you choose which version to keep.

3. **Stores metadata:**
   - Uploads file `mtime` to S3 object metadata (`x-amz-meta-mtime`)
   - Tracks sync state locally in `sync-state.json` (this device only)

#### Metadata Tracking

**Local metadata** (`sync-state.json` in the plugin folder, `.obsidian/plugins/aitta-sync/`):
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
  "target": "my-bucket/vault-personal/",
  "version": 2
}
```

The sync state describes what **this device** last synced with **this bucket and prefix**. It is never uploaded: another device's history would make files missing on this device look deleted. Version 1.0 uploaded a `.sync-metadata.json` file; current versions ignore it, and you can delete it from QStorage.

### Manual Sync Flow

#### Step 1: Trigger Sync

Choose **Sync Now** or **Review sync** in the plugin settings. You can also open a preview from the ribbon icon or the **Aitta Sync: Sync Now** command.

#### Step 2: Sync Analysis

Plugin analyzes vault:
- Scans all local files
- Lists all remote files in QStorage
- Compares timestamps and metadata
- Categorizes files: upload, download, conflict, unchanged

**Processing time:** Usually < 5 seconds for 1,000 files

#### Step 3: Sync preview

Review the planned removals from QStorage and from this device and where each can be recovered. Expand a section to see individual paths. Many removals require an explicit confirmation. Choose **Apply sync** to continue or **Cancel** to close the preview.

#### Step 4: Conflict resolution

When versions differ, choose **Resolve conflicts**. Each file shows why it needs review and when each version was modified.

- **Keep both** is the initial choice. The device version keeps its original name and the QStorage version is saved as a separate conflict copy.
- **Keep newer** keeps the version with the later timestamp when both dates are known and differ.
- **Keep this device's version** uploads that version to QStorage.
- **Keep the QStorage version** downloads that version to this device.

Choose **Apply sync** after reviewing the conflict choices.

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
- Status bar shows "Synced" with timestamp, or the number of failed files

### Auto-Sync Flow

**How it works:**

1. **Something to sync**
   - Obsidian starts, or you save a file (vault events `create`, `modify`, `delete`, `rename`), or the check interval elapses
   - Changes made while a sync runs trigger one more sync afterwards

2. **Debouncing (3 seconds)**
   - Plugin waits for more changes
   - Timer resets if you make another change
   - Prevents rapid successive syncs while typing

3. **Trigger sync (within 5 seconds)**
   - After 3 seconds of inactivity
   - No preview modal (syncs directly)
   - Status bar shows "Syncing..."

4. **Conflicts and mass deletions**
   - Auto-sync pauses and shows a notification instead of syncing
   - Choose **Review sync** to review and resolve
   - A successful manual sync resumes auto-sync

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
| `Ready to sync` | Configured and awaiting the first successful check |
| `Changes ready to review` | A successful check found changes to apply |
| `Up to date` | The last completed check found no work remaining |
| `Checking for changes` or `Syncing` | Analysis or sync is in progress |
| `Auto-sync paused` | Paused manually, or waiting for review after conflicts or many deletions |
| `Sync needs attention` | A check or sync reported a problem |
| `Not configured` | Enter credentials and a bucket in the plugin settings |

Click the desktop status bar to open plugin settings. On mobile, open the settings directly to see the same **Sync status** row.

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
- Use "Force full sync" to rebuild metadata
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
3. Click "Test connection" to verify
4. Click "Sync Now"
5. Review preview (likely all uploads for first sync)
6. Click **Apply sync**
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
3. Install the Aitta plugin
4. Enter the QStorage keys, choose **Save keys**, and enter the same bucket name
5. Click "Sync Now"
6. Preview shows all downloads (entire vault)
7. Click **Apply sync**
8. Wait for download to complete
9. Done! Your entire vault is now on the new device

**Important:**
- Use exact same bucket name and prefix
- A new device starts without sync history: it downloads what it is missing, never deletes files from QStorage on its first sync, and shows a conflict for any note that already exists locally with different content
- Do not copy another device's `.obsidian/plugins/aitta-sync/sync-state.json`: if you do, the mass-deletion guard stops the sync and asks you first

### Workflow 3: Daily Multi-Device Use

**Goal:** Seamless sync across laptop, desktop, and mobile

**Setup (once per device):**
1. Enable "Auto-Sync" in settings
2. Verify status bar shows "Synced ✓"

**Daily workflow:**
1. Work normally in Obsidian on any device
2. Plugin syncs automatically in background (3s debounce)
3. Switch to another device
4. Plugin syncs on startup and checks for changes regularly (or click "Sync Now" for immediate sync)
5. All devices stay synchronized automatically

**Conflict handling:**
- If you edit the same file on 2 devices before syncing
- Plugin detects conflict and shows notification
- Review the conflict and keep both if you need both edits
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
3. **Back online:** The next periodic check or file change syncs everything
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
1. Go to Settings → Aitta Sync → File Exclusions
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
- WebView environment (not full Node.js); all requests go through Obsidian's own networking
- Multipart upload may be slower on mobile networks
- Background sync may be limited by OS; auto-sync runs again when Obsidian returns to the foreground or the network comes back
- File names with accents are matched however the device spells them (iOS and macOS can store "é" as two characters), so a note never becomes two
- iCloud vaults: notes that are not downloaded yet are reported as "could not be checked" and are never deleted or uploaded empty

**Recommendation:**
- Test with small vault first
- Use manual sync on mobile for better control
- Exclude very large files from mobile sync

## Troubleshooting

### Plugin Not Showing Up

**Symptoms:** Plugin doesn't appear in Community plugins list

**Solutions:**
1. Verify plugin folder exists: `.obsidian/plugins/aitta-sync/`
2. Check required files present: `main.js`, `manifest.json`, `styles.css`
3. Restart Obsidian completely
4. Check that you’re running Obsidian 1.11.5 or later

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
1. **Test connection first:** Click "Test connection" in settings
2. **Check credentials:** Verify Access Key, Secret Key, Bucket Name
3. **Check bucket exists:** Create bucket in QConsole if needed
4. **Check network:** Verify internet connection
5. **Check error messages:** Status bar shows specific error
6. **Force full sync:** Clear metadata and retry
7. **Check console:** `Ctrl+Shift+I` → Console tab for details

### Files Not Syncing

**Symptoms:** Some files not uploading or downloading

**Solutions:**
1. **Check exclusions:** File might match exclusion pattern
2. **Check file permissions:** Verify file is accessible in Obsidian
3. **Check file size:** Very large files may timeout (retry)
4. **Check timestamps:** Files with matching timestamps skipped
5. **Force full sync:** Re-analyze all files
6. **Check console:** Errors logged for specific files

### Conflicts Not Resolving

**Symptoms:** Conflicts keep appearing for same files

**Solutions:**
1. **Check timestamps:** System clock synchronized on all devices?
2. **Check auto-sync:** Disable auto-sync temporarily on one device
3. **Manual resolution:** Use "Keep Both", rename/delete duplicate
4. **Force full sync:** Reset sync state on all devices
5. **Check file changes:** File actually being edited on multiple devices?

### Status Bar Not Updating

**Symptoms:** Status bar stuck on "Syncing..." or not changing

**Solutions:**
1. **Restart Obsidian:** Status bar refreshes on restart
2. **Click status bar:** Opens settings, may trigger refresh
3. **Reload plugins:** Settings → Community plugins → Reload
4. **Check console:** Error may have occurred silently
5. **Force full sync:** Reset sync state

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
1. **Force full sync:** Clears and rebuilds metadata
2. **Delete local metadata:** `.obsidian/plugins/aitta-sync/sync-state.json`, then restart Obsidian
3. **Last resort:** Force full sync on every device, one device at a time

## Security & Privacy

### Credential Storage

Aitta stores both keys in Obsidian’s Secret Storage, outside the vault. Enter and save the keys on each device. A copy of the vault’s settings leaves the new vault unconfigured once the legacy keys have been removed.

Obsidian uses the system’s credential protection where available. Some Linux setups lack a system secret store, which can leave secrets unencrypted in Obsidian’s app data. Community plugins can read secrets available to the vault. On mobile, Obsidian can share that storage across vaults on the same device. Aitta omits credentials from its console logs, error messages and diagnostic report.

If you’re upgrading from an older Aitta build, open the vault with Aitta enabled, then quit Obsidian completely and reopen it. Aitta removes the original keys from `.obsidian/plugins/aitta-sync/data.json` after confirming that they survived the restart in Secret Storage. Until then, Aitta keeps the original copy so a failed migration won’t strand you without keys.

**What someone with your keys could do:** read, change and delete everything in your bucket, and therefore on every device that syncs with it. If the key is not limited to one bucket, it may reach your other buckets too.

Older backups can still contain the original settings file with readable keys. Check copies that include `.obsidian`, such as these:
- Cloud folders (iCloud Drive, Dropbox, OneDrive, Google Drive)
- Git backups, for example the Obsidian Git plugin pushing to a public repository
- A zipped copy of the vault sent to someone else

**Best practices:**
- Create a QStorage key for Aitta that can only access the sync bucket, not your whole account
- Keep any settings file that still contains legacy keys out of Git and shared copies of the vault
- If the keys might have leaked, revoke them in QConsole and enter new ones on each device
- Revoke old credentials in QConsole when you stop using a device

### Data Encryption

**QStorage:**
- QStorage is a decentralized, S3-compatible storage service with built-in encryption ([QStorage docs](https://docs.quilibrium.com/docs/category/qstorage/))
- Files on the Quilibrium network are stored encrypted. Node operators cannot read them; only someone with your access keys can.

**What Aitta does:**
- All traffic to QStorage uses HTTPS (encrypted in transit)
- Aitta does **not** encrypt files before uploading them. Your notes leave your device as they are, and QStorage encrypts them.
- Because your access keys are what unlock your files, protect them: see [Credential Storage](#credential-storage)
- Optional encryption on your device, before upload, may come in a future version

### Data Privacy

**What gets synced:**
- Your vault files (notes, attachments, etc.)
- File metadata (modification times, sizes)
- Obsidian settings, themes and plugins (the `.obsidian` folder), unless you turn off **Sync community plugins** or **Sync other Obsidian configuration** on that device
- Hidden folders you list under **Also sync these hidden folders**

**What does NOT get synced:**
- Plugin credentials (local only)
- Sync state (each device keeps its own, see [Metadata Tracking](#metadata-tracking))
- Other files and folders whose names start with a dot, such as `.git` or plugin caches like `.smart-env`
- System files or OS data
- Other Obsidian vaults

**QStorage privacy:**
- Decentralized storage built on the Quilibrium Network
- Files stored encrypted: node operators cannot read them (see [Data Encryption](#data-encryption))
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
- Recovery depends on the device's Deleted files setting and the QStorage retention setting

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
2. Verify credentials in QConsole

**Include in bug report:**
1. The diagnostic report: **Settings, Aitta Sync, Troubleshooting, Copy diagnostic report**. It contains the plugin and Obsidian versions, the platform, a settings summary, the last sync result and the recent log. Keys, the bucket name and the prefix are removed; file names from the log are included, so read it before posting.
2. Steps to reproduce
3. Expected vs actual behavior

Beta testers: see the [beta test checklist](beta-testing.md).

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

*Last updated: 2026-11-29*
_Plugin version: 1.0.0_

*Last updated: 2026-11-30*
