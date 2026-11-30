<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/svg/aitta-wordmark-dark-bg.svg">
    <img src="brand/svg/aitta-wordmark.svg" alt="Aitta" height="56">
  </picture>
</h1>

**Private sync for your notes.**

Sync your Obsidian vault across devices on QStorage, Quilibrium's decentralized storage with built-in encryption. Review changes before applying them, or enable auto-sync after the first manual sync.

> [!WARNING]
> **Aitta Sync is in beta.** Sync can overwrite or delete files on your devices and in QStorage, and bugs can cause permanent data loss. We recommend starting with a disposable test vault and a dedicated, empty bucket or bucket prefix.
>
> If you choose to test on your real vault right away, **make a full backup of the vault before your first sync**. Keep the backup outside the synced vault and QStorage prefix so you can restore your notes and attachments if anything goes wrong.

## Privacy and security

- **Stored encrypted.** Files on the Quilibrium network are encrypted: node operators cannot read them, only someone with your access keys can. Quilibrium: "All data is encrypted and distributed across the network — only you can decrypt it." ([QConsole](https://quilibrium.com/qconsole))
- **Encrypted by QStorage, not on your device.** Aitta sends your notes to QStorage over HTTPS, and QStorage encrypts them. Aitta adds no encryption of its own before upload.
- **Your access keys unlock your files.** Aitta saves them in Obsidian’s Secret Storage, outside the vault. If you’re upgrading, fully restart Obsidian after Aitta first opens so it can verify the move and remove the old keys from its settings file. Use a QStorage key limited to your sync bucket, and revoke it in QConsole if an earlier copy may have leaked.
- **Stays on your device:** your keys, the sync history, and Obsidian's own settings (the `.obsidian` folder). The diagnostic report removes keys, bucket names and prefixes.

More detail in the [user guide](docs/user-guide.md#security--privacy).

## What it costs

Aitta is free. You pay Quilibrium for QStorage, and only above the free tier:

- **Free tier:** 5 GB of storage, with no time limit. A vault of mostly text notes fits easily.
- **Above 5 GB:** usage-based, payable in regular currency or crypto. At Quilibrium's listed base rates, storage costs $0.02 per GB (AWS S3: $0.023) and API calls $0.0005 per 1,000 (AWS S3: $0.005, ten times more).

Current prices and a cost calculator are on the [QConsole page](https://quilibrium.com/qconsole). Rates above as listed in November 2026.

## Install the beta

Requires Obsidian 1.11.5 or later on each device.

### Install with BRAT (recommended)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs Aitta from GitHub and can update it when new releases are available. It works on Windows, macOS, Linux, Android, iPhone, and iPad. Repeat these steps on each device and vault where you want to use Aitta.

1. In Obsidian, open **Settings > Community plugins**, turn off Restricted mode if prompted, and browse for **BRAT**. Install and enable it.
2. Open the command palette and run **BRAT: Add a beta plugin for testing**.
3. Enter `https://github.com/lamat1111/aitta-sync` and add the plugin.
4. In **Settings > Community plugins**, enable **Aitta Sync**.

To get future releases, use BRAT's update command or enable automatic updates in BRAT's settings.

### Install manually

Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/lamat1111/aitta-sync/releases/latest), or [build them from source](#build-from-source) on a computer. Install the three files on each device you want to test. They go directly in your test vault's `.obsidian/plugins/aitta-sync/` folder. Create any missing folders. To update manually, replace the files with those from a newer release and restart Obsidian.

| Platform | Where to copy the files |
| --- | --- |
| Windows | Open the test vault folder in File Explorer and copy the files into `.obsidian/plugins/aitta-sync/`. |
| macOS | Open the test vault folder in Finder and press **Command+Shift+.** to show hidden folders, then copy the files into `.obsidian/plugins/aitta-sync/`. |
| Linux | Open the test vault folder in your file manager, turn on **Show Hidden Files**, then copy the files into `.obsidian/plugins/aitta-sync/`. |
| Android | Create a local test vault in Obsidian and note its storage location. Transfer the three files to your device, enable **Show hidden files** in your file manager, then copy them into the vault's `.obsidian/plugins/aitta-sync/`. |
| iPhone and iPad | Create a local test vault in Obsidian. It appears under **On My iPhone** or **On My iPad > Obsidian**. Save the three files to your device and use a file manager that can access hidden folders, such as Taio, to copy them into the vault's `.obsidian/plugins/aitta-sync/`. Apple's Files app hides `.obsidian`. See [Obsidian's configuration folder guide](https://obsidian.md/help/Files%2Band%2Bfolders/Configuration%2Bfolder). |

Reopen Obsidian on each device. In **Settings > Community plugins**, turn off Restricted mode if prompted, then enable **Aitta Sync** under **Installed plugins**.

## Run your first test sync

1. Create a bucket and get access keys in [QConsole](https://qconsole.quilibrium.com).
2. In **Settings > Aitta Sync**, enter your access keys and choose **Save keys**. Enter your bucket name and test prefix (for example, `beta-test/`). Use the same bucket and prefix on each test device.
3. Run **Test connection** on both devices. Leave **Enable auto-sync** off for the first test.
4. Create a sample note on one device. Choose **Sync Now** in the **Sync status** row, check that the preview shows the expected upload, and choose **Apply sync**. On the second device, repeat the sync and check that the note opens there.
5. Use the [beta test checklist](docs/beta-testing.md) for edits, deletions, conflicts, and instructions for reporting results.

For agent-assisted setup, point your agent to the [QStorage setup skill](skills/qstorage-setup/SKILL.md). It includes a sample IAM policy scoped to one bucket.

## Settings, plugins and hidden folders

**Settings and plugins.** Aitta syncs your Obsidian configuration folder (`.obsidian`): settings, community plugins, and which plugins are on. To keep a separate setup on one device, such as a phone, turn off **Sync community plugins** or **Sync other Obsidian configuration** on that device before its first sync. New mobile installs start with **Sync community plugins** off. The switches apply only to that device, so your desktops can still share their configuration.

Turning a switch off never deletes anything: copies already on the device or in QStorage stay where they are. When you turn it back on, Aitta compares the copies as on a first sync. Identical files are kept, and different ones become conflicts for you to choose.

**Hidden folders.** Obsidian ignores files and folders whose names start with a dot, and so does Aitta, except `.obsidian`. Most are caches that each device rebuilds, like `.smart-env` from Smart Connections, or tools for one computer, like `.git` and `.vscode`. If a plugin keeps data you need on every device in a hidden folder, add it under **Also sync these hidden folders**, one per line. This also applies only to the device where you set it.

Hidden files synced by Aitta 1.0.5 or earlier stay where they are. Aitta stops tracking them without deleting anything.

## Sync and recover files

- **Sync status** shows when Aitta is checking, how many files auto-sync has processed, and the last result. On desktop, click the status bar item to open the same settings.
- The preview lists uploads, downloads, conflicts, and removals. It shows removal counts separately for QStorage and the current device and explains where copies can be recovered. Choose **Apply sync**, or **Resolve conflicts** when two versions need review. **Keep both** is the initial choice for each conflict.
- **Enable auto-sync** is off by default. When enabled, it checks on startup, on file changes, and on the configured interval. Each interval check lists your files in QStorage, about one request per 1,000 files. It pauses for conflicts or many deletions. Choose **Review sync** to see a fresh preview.
- To stop before closing Obsidian, click **Pause** and wait for **Auto-sync paused**. Active file operations finish and their results are saved. **Resume** checks the vault again. If an interrupted overwrite leaves uncertain contents, Aitta keeps both copies and reports the recovery path in the diagnostic report.
- Obsidian's **Deleted files** setting controls how removals on this device are handled. QStorage can keep remote removals for 30 days (the default) or indefinitely, or skip keeping a copy. Use the same retention setting on devices sharing a bucket and prefix.
- To recover a copy kept in QStorage, open the command palette and choose **Aitta Sync: Restore deleted file**. Search by vault path and choose the deletion date. If the original path is occupied, the plugin asks before restoring under a different name.
- If a manual sync runs into problems, use **Retry** to recheck the preview. **Copy diagnostic report** removes credentials, bucket names, and prefixes. Review the report before sharing it, since logs can include file paths.

Workspace layouts and vault trash are excluded by default. Add your own glob patterns in **Exclude patterns**. The [user guide](docs/user-guide.md) covers exclusions, prefix migration, and troubleshooting.

## Current limitations

- **Android downloads are limited to 20 MiB per file.** Sync reports larger files and continues with the rest of the vault. The QStorage copy and any existing local copy are preserved. This limit also applies when restoring a file or downloading a remote version to resolve a conflict. Android can still upload larger files using multipart uploads.
- **Retry after a connection error may close the Android preview.** Once the connection is back, choose **Sync Now** to run a fresh check.

## Build from source

```sh
npm install
npm run build
npm test
```

The production files are in `dist/`. Use `npm run dev` for rebuilds while editing, or `npx tsc --noEmit` for a type check. Run the production build before the offline test suite, which checks the generated mobile bundle.

## Contributing

Contributions are welcome: bug reports, ideas and pull requests.

- **Report a bug:** open an issue. Say your platform (Windows, macOS, Linux, Android, iOS) and what you expected to happen. If you can, add the report from **Settings → Aitta Sync → Copy diagnostic report**. It hides your keys, but it lists file names, so check it before you post.
- **Security problems:** don't open a public issue. Use GitHub's private vulnerability reporting on this repository.
- **Pull requests:** run `npm run build` and `npm test` before you open one. If you change how sync works, add a test in `tests/sync/` and follow the sync safety rules in [AGENTS.md](AGENTS.md). CI runs the same checks on every pull request.
- Never include access keys, bucket names or personal paths in issues, logs or screenshots.

## About the name

An *aitta* is a traditional Finnish farm storehouse. A sturdy place to store your notes and keep them in sync across devices. The logo depicts an *aitta* as a stack of logs that forms the letter A.

## License

[AGPL-3.0](LICENSE).

*Last updated: 2026-11-30*
