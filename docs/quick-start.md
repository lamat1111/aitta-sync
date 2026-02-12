# QStorage Sync - Quick Start Guide

Get your Obsidian vault syncing with QStorage in 5 minutes.

---

## Prerequisites (2 minutes)

Before you start:

1. **QStorage Account** - Sign up at [QConsole](https://console.quilibrium.com)
2. **Create a Bucket** - In QConsole, create a new bucket (e.g., `my-obsidian-vault`)
3. **Get Credentials** - Copy your Access Key ID and Secret Access Key

---

## Installation (1 minute)

### Option 1: Manual Install

1. Download latest release from [Releases](https://github.com/nickshouse/obsidian-qstorage-sync/releases)
2. Extract `main.js`, `manifest.json`, `styles.css` to:
   ```
   YourVault/.obsidian/plugins/obsidian-qstorage-sync/
   ```
3. Restart Obsidian
4. Enable plugin: **Settings → Community plugins → QStorage Sync** (toggle ON)

### Option 2: BRAT (Beta Testing)

1. Install [BRAT plugin](https://github.com/TfTHacker/obsidian42-brat)
2. Add repo URL in BRAT settings
3. Enable QStorage Sync in Community plugins

---

## Setup (2 minutes)

### Step 1: Open Settings

**Settings → QStorage Sync**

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
2. Click **"Proceed"**
3. Wait for sync to complete
4. Done! Your vault is backed up

---

## Basic Usage

### Manual Sync (Recommended at First)

Click **"Sync Now"** whenever you want to sync:
- Before switching devices
- After making important changes
- When you see "Sync needed" in status bar

### Enable Auto-Sync (Optional)

Once comfortable with the plugin:

1. **Settings → QStorage Sync**
2. Toggle **"Enable automatic sync on file change"** ON
3. Plugin now syncs automatically (3s after you stop typing)

---

## Sync to Another Device

### On Your Second Device

1. Install Obsidian
2. Create new empty vault
3. Install QStorage Sync plugin
4. Enter **same credentials** (Access Key, Secret Key, Bucket Name)
5. Click **"Sync Now"**
6. Click **"Proceed"** (downloads everything)
7. Your entire vault is now synced!

---

## Handling Conflicts

If you edit the same file on 2 devices before syncing:

### Conflict Modal Appears

```
notes/example.md
  Local:  Modified 2 hours ago
  Remote: Modified 30 minutes ago

◉ Keep Newer (Recommended)
○ Keep Local
○ Keep Remote
○ Keep Both
```

**Choose an option:**
- **Keep Newer** - Automatically uses most recent (recommended)
- **Keep Local** - Use your local version
- **Keep Remote** - Use the version from QStorage
- **Keep Both** - Save both as separate files

Click **"Continue"** and sync proceeds.

---

## Exclude Files (Optional)

To exclude files from sync:

1. **Settings → QStorage Sync → File Exclusions**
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

## Status Bar

Bottom-right corner shows current status:

| Icon | Meaning |
|------|---------|
| `Synced ✓` | Everything up to date |
| `Syncing...` | Sync in progress |
| `⚠ Conflicts` | Need to resolve conflicts |
| `⚠ Error` | Click for details |

**Click status bar** to open settings.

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

1. Check files are in `.obsidian/plugins/obsidian-qstorage-sync/`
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

### 2. Always Wait for "Synced ✓"
- Don't close Obsidian mid-sync
- Wait for status bar to show "Synced ✓"
- Especially important before switching devices

### 3. Resolve Conflicts Promptly
- Don't ignore conflict notifications
- "Keep Newer" is usually safe
- Use "Keep Both" if unsure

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

## Quick Reference Card

```
┌─────────────────────────────────────────────────┐
│ ESSENTIAL COMMANDS                              │
├─────────────────────────────────────────────────┤
│ Sync Now:          Click button or status bar  │
│ Test Connection:   Settings → Test Connection  │
│ Auto-Sync:         Toggle in settings          │
│ Pause Sync:        Pause Auto-Sync button      │
│ Force Full Sync:   Advanced → Force Full Sync  │
├─────────────────────────────────────────────────┤
│ STATUS BAR ICONS                                │
├─────────────────────────────────────────────────┤
│ ✓ Synced          Everything up to date        │
│ 🔄 Syncing...      In progress                  │
│ ⚠ Conflicts       Need resolution              │
│ ⚠ Error           Click for details            │
├─────────────────────────────────────────────────┤
│ CONFLICT RESOLUTION                             │
├─────────────────────────────────────────────────┤
│ Keep Newer:        Use most recent (safe)       │
│ Keep Local:        Use your version             │
│ Keep Remote:       Use QStorage version         │
│ Keep Both:         Save both copies             │
├─────────────────────────────────────────────────┤
│ EXCLUSION PATTERNS                              │
├─────────────────────────────────────────────────┤
│ *.tmp              Exclude temp files           │
│ folder/**          Exclude entire folder        │
│ *.log              Exclude log files            │
│ drafts/*.md        Exclude drafts folder        │
└─────────────────────────────────────────────────┘
```

---

_Last updated: 2026-02-12_
_For detailed information, see [Complete User Guide](user-guide.md)_
