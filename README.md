<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/svg/aitta-wordmark-dark-bg.svg">
    <img src="brand/svg/aitta-wordmark.svg" alt="Aitta" height="56">
  </picture>
</h1>

A sturdy storehouse for your Obsidian vault: sync across your devices on Quilibrium's QStorage.

Sync an Obsidian vault across devices using Quilibrium's S3-compatible QStorage. Review changes before applying them, or enable auto-sync after the first manual sync.

## Install and connect

1. Create a bucket and get access keys in [QConsole](https://qconsole.quilibrium.com).
2. Place `main.js`, `manifest.json`, and `styles.css` in your vault's `.obsidian/plugins/aitta-sync/` directory. See the [installation guide](docs/installation.md) or build those files from source below.
3. Enable **Aitta Sync** under **Settings > Community plugins**.
4. Enter the access keys, bucket name, and optional bucket prefix in the plugin settings. Use the same bucket and prefix on every device that syncs this vault.
5. Run **Test Connection**, then choose **Sync Now** in the **Sync status** row.

## Sync and recover files

- **Sync status** shows the last successful check, any reason auto-sync paused, and the current bucket and prefix. On desktop, click the status bar item to open the same settings.
- The preview lists uploads, downloads, conflicts, and removals. It shows removal counts separately for QStorage and the current device and explains where copies can be recovered. Choose **Apply sync**, or **Resolve conflicts** when two versions need review. **Keep both** is the initial choice for each conflict.
- **Enable Auto-Sync** is off by default. When enabled, it checks on startup, on file changes, and on the configured interval. It pauses for conflicts or many deletions. Choose **Review sync** to see a fresh preview.
- Obsidian's **Deleted files** setting controls how removals on this device are handled. QStorage can keep remote removals for 30 days (the default) or indefinitely, or skip keeping a copy. Use the same retention setting on devices sharing a bucket and prefix.
- To recover a copy kept in QStorage, open the command palette and choose **Aitta Sync: Restore deleted file**. Search by vault path and choose the deletion date. If the original path is occupied, the plugin asks before restoring under a different name.
- If a manual sync runs into problems, use **Retry** to recheck the preview. **Copy diagnostic report** removes credentials, bucket names, and prefixes. Review the report before sharing it, since logs can include file paths.

Workspace layouts and vault trash are excluded by default. Add your own glob patterns in **Exclude Patterns**. The [user guide](docs/user-guide.md) covers exclusions, prefix migration, and troubleshooting. See the [beta testing guide](docs/beta-testing.md) for desktop and mobile test scenarios.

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

## License

[AGPL-3.0](LICENSE).

*Last updated: 2026-11-29*
