# Aitta - Quick Start Guide

Get your Obsidian vault syncing with QStorage in 5 minutes.

---

## Prerequisites (2 minutes)

Before you start:

1. Sign in to [QConsole](https://console.quilibrium.com) and create a dedicated private bucket for your Obsidian vault, such as `my-obsidian-vault`.
2. Create a dedicated IAM user in QConsole for Aitta Sync. Attach a policy that allows the user to list only that bucket and to read, write, and delete objects within it.
3. Generate an access key for that IAM user. Enter its Access Key ID, Secret Access Key, and bucket name in Aitta Sync settings.

The plugin reads these values from Obsidian settings. Developers running `npm run test:live` use `.env` in the project root with `QSTORAGE_ACCESS_KEY_ID`, `QSTORAGE_SECRET_ACCESS_KEY`, and `QSTORAGE_TEST_BUCKET`. Use a separate test bucket and credentials scoped to it.

---

## Installation (1 minute)

### Option 1: Manual Install

1. Download latest release from [Releases](https://github.com/nickshouse/aitta-sync/releases)
2. Extract `main.js`, `manifest.json`, `styles.css` to:
   ```
   YourVault/.obsidian/plugins/aitta-sync/
   ```
3. Restart Obsidian
4. Enable plugin: **Settings → Community plugins → Aitta Sync** (toggle ON)

### Option 2: BRAT (Beta Testing)

1. Install [BRAT plugin](https://github.com/TfTHacker/obsidian42-brat)
2. Add repo URL in BRAT settings
3. Enable Aitta Sync in Community plugins

---

## Setup (2 minutes)

### Step 1: Open Settings

**Settings → Aitta Sync**

### Step 2: Enter Credentials

```
Access Key ID:     [paste from QConsole]
Secret Access Key: [paste from QConsole]
Bucket Name:       [your bucket name]
```

### Step 3: Test Connection

Click **"Test Connection"**
- Success: `✓ Connected to bucket 'your-bucket' on QStorage`
- Error: Double-check credentials and bucket name

### Step 4: First Sync

Click **"Sync Now"**
1. Review preview (shows what will upload)
2. Choose **Apply sync**
3. Wait for sync to complete
4. Done! Your vault is backed up

---

## Basic Usage

### Manual Sync (Recommended at First)

Click **"Sync Now"** whenever you want to sync:
- Before switching devices
- After making important changes
- From the **Sync status** row in settings

### Enable Auto-Sync (Optional)

Once comfortable with the plugin:

1. **Settings → Aitta Sync**
2. Turn on **Enable Auto-Sync**
3. Plugin now syncs automatically (3s after you stop typing)

---

## Sync to Another Device

### On Your Second Device

1. Install Obsidian
2. Create new empty vault
3. Install the Aitta plugin
4. Enter the access keys and use the same **bucket and prefix** as on the first device
5. Click **"Sync Now"**
6. Choose **Apply sync** (downloads everything)
7. Your entire vault is now synced!

---

## Handling Conflicts

If versions differ, choose **Resolve conflicts** in the preview. The dialog explains why each file needs review. **Keep both** starts selected, saving the QStorage version as a separate conflict copy. You can choose a single version for any file before clicking **Apply sync**.

---

## Exclude Files (Optional)

To exclude files from sync:

1. **Settings → Aitta Sync → File Exclusions**
2. Add patterns (one per line):
   ```
   *.tmp
   attachments/videos/**
   private-notes/**
   ```
3. Save settings

**Already excluded by default:**
- `.obsidian/workspace.json` (device-specific layout)
- `.obsidian/workspace-mobile.json` (mobile layout)
- `.trash/` (deleted files)

---

## Sync status

Open **Settings > Aitta Sync** to see the current bucket and prefix, the last successful check, and any reason auto-sync paused. Choose **Review sync** after a conflict or a pause for many deletions. The desktop status bar opens the same settings.

To recover a copy retained in QStorage, open the command palette and choose **Aitta Sync: Restore deleted file**. Search by vault path and pick the deletion date.

---

## Troubleshooting

### Can't Connect?

1. Check credentials in QConsole
2. Verify bucket exists
3. Check internet connection

### Files Not Syncing?

1. Click "Test Connection" first
2. Check file isn't in exclusion patterns
3. Try "Force Full Sync" (Advanced settings)

### Plugin Not Showing Up?

1. Check files are in `.obsidian/plugins/aitta-sync/`
2. Verify `main.js` exists and isn't empty
3. Restart Obsidian completely

### Persistent Issues?

- Open Developer Console: `Ctrl+Shift+I` (Windows) or `Cmd+Option+I` (Mac)
- Check Console tab for errors
- See [Full User Guide](user-guide.md#troubleshooting) for detailed solutions

---

## Tips & Best Practices

### 1. Test First
- Start with a small test vault
- Try manual sync before enabling auto-sync
- Verify sync works on one device before adding more

### 2. Wait for the sync to finish

Check for **Up to date** before closing Obsidian or switching devices.

### 3. Review conflicts

Use **Keep both** when you want to preserve both edits.

### 4. Exclude Large Files
- Videos, large PDFs can slow sync
- Use exclusion patterns for media folders
- Keep sync fast and efficient

### 5. One Bucket Per Vault
- Don't mix multiple vaults in one bucket
- Or use bucket prefixes to organize
- Keeps things clean and organized

---

## Learn More

**Full Documentation:**
- [Complete User Guide](user-guide.md) - All features and workflows
- [Installation & Distribution Guide](installation.md) - Detailed setup and release workflow

**QStorage Resources:**
- [QConsole](https://console.quilibrium.com) - Manage credentials
- [Quilibrium Docs](https://quilibrium.com/docs) - QStorage documentation

---

## Quick reference

- **Sync Now / Review sync** opens a fresh preview.
- **Retry** checks again after a failed or incomplete sync.
- **Copy diagnostic report** prepares a redacted report for troubleshooting.
- **Aitta Sync: Restore deleted file** opens the searchable QStorage trash.

*Last updated: 2026-11-29*
