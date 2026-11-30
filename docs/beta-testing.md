# Aitta beta test checklist

Thank you for testing. This takes about 15 minutes. **Beta bugs can cause permanent data loss.** Use a disposable test vault and a dedicated, empty bucket or bucket prefix. Keep a separate backup of any real notes you copy into the test vault.

> **Renamed to Aitta (2026-11-29).** The plugin folder is now `.obsidian/plugins/aitta-sync/`. If you tested the earlier "QStorage Sync" build, disable and delete the old `obsidian-qstorage-sync` folder, install the new one, and enter your keys again. The first sync after that starts fresh: identical files are adopted, differing ones are shown as conflicts, nothing is overwritten.

You need two devices that sync the same bucket and prefix, for example your phone and a computer. To sync, choose **Sync Now**, review the preview, then choose **Apply sync** or **Resolve conflicts** if prompted.

## Before you start

1. Follow the [beta installation instructions](../README.md#install-the-beta) on both devices. Enter the same Access Key and Secret Key, choose **Save keys**, then enter the same Bucket and Bucket Prefix (for example `beta-test/`).
2. Press **Test connection** on both. It must say the bucket is readable and writable.
3. Note your device model, operating system version and Obsidian version (Settings, About).

## Checks

| # | Do this | It passes if |
|---|---------|--------------|
| 1 | Create a note on the phone, sync the phone, then sync the computer | The note appears on the computer |
| 2 | Create a note called `Città é perché.md` in a folder called `Ünïcode` on the phone, sync both devices twice | Exactly one copy on each device; the second sync on each says nothing to do |
| 3 | Edit that note on the computer, sync the computer, then sync the phone | The phone shows the edit, still only one copy |
| 4 | Delete a note on the phone, sync the phone, then sync the computer | Gone on both; a copy is in the computer's `.trash/` folder |
| 5 | Edit the same note on both devices, sync the computer, then the phone, choose **Keep both** | Both versions end up on both devices (one named `...-conflict-<date>`) |
| 6 | Turn on **Enable auto-sync** on the phone, edit a note on the computer and sync it, then wait with Obsidian open on the phone | The change arrives within the check interval (5 minutes by default) |
| 7 | With auto-sync on, edit a note on the phone, switch to another app straight away, come back after 2 minutes | The status bar does not stay on "Syncing"; the edit reaches the computer; no duplicate or lost text |
| 8 | Turn on airplane mode and sync the phone | A clear network error; nothing is deleted. Turn airplane mode off: the next sync completes |
| 9 | Add a photo or PDF of about 20 MB on the computer, sync both | It opens on the phone, same size |
| 10 | iPhone with an iCloud vault only: let iOS offload some notes (or open the vault on a fresh device), then sync | No notes are deleted or emptied; files that are not downloaded yet are listed as "could not be checked" |

## Reporting a problem

1. Open **Settings, Aitta Sync, Troubleshooting** and press **Copy diagnostic report**. If copying is not allowed on your device, a window opens with the report to select and copy by hand.
2. Read it before posting. Your keys, bucket name and bucket prefix are removed, but **file names from the log are included**. Edit out any you do not want to share.
3. Open an issue with: the check number, what you did, what happened, what you expected, and the report.

Please also report a pass: "all checks passed on iPhone 13, iOS 17.5, Obsidian 1.11.5" is just as useful.

---

_Last updated: 2026-11-29_
