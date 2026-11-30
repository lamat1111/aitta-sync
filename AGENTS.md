# AGENTS.md

Guidance for AI coding agents working in this repository. `CLAUDE.md` only imports this file, so keep all instructions here.

## Start here

- For QStorage setup or connection troubleshooting, read the [QStorage setup skill](skills/qstorage-setup/SKILL.md). Use a private bucket and an IAM user with permissions scoped to that bucket.
- For plugin changes, start with the entry point in `src/main.ts` and the sync safety rules below. Verify sync behavior with the offline test suite before using a real bucket.

## Project Overview

This is **Aitta** (shown in Obsidian as "Aitta Sync"), an Obsidian plugin that syncs vault files with Quilibrium's QStorage (S3-compatible decentralized storage). The plugin uses the AWS S3 SDK against a custom endpoint (`https://qstorage.quilibrium.com`, region `q-world-1`).

## Build & Development Commands

```bash
# Install dependencies
npm install

# Development mode (esbuild watch with sourcemaps)
npm run dev

# Production build (minified, no sourcemaps, output to dist/)
npm run build

# Type-check only (no emit)
npx tsc --noEmit

# Install plugin into an Obsidian vault for testing (Windows)
powershell -File install-local.ps1 -VaultPath "C:\path\to\vault"

# Install plugin into an Obsidian vault for testing (macOS/Linux)
./install-local.sh /path/to/vault
```

Tests:

- `npm test` runs every `tests/sync/*.test.ts` except `live.test.ts`: simulated devices (in-memory vaults + an in-memory S3 in `tests/sync/fakes.ts`) drive the real analyzer and engine. Offline, ~1s. `sync.test.ts` holds the core scenarios, `ios.test.ts` Unicode names / iCloud / suspension / the WebKit floor, `diagnostics.test.ts` the report redaction, `regressions.test.ts` older behaviour, `lost-writes.test.ts` writes QStorage acknowledges but drops, `hidden-files.test.ts` dot files and the config folder. Add a scenario for any sync behaviour change, and check it fails without the fix.
- `FakeVault(honorsMtime, names)` models file systems: `'exact'` (Windows/Android, NFC and NFD are two files), `'insensitive'` (APFS), `'decompose'` (stores new names as NFD). `unstatable` and `evicted` simulate iCloud placeholders.
- `npm test` needs a fresh `npm run build`: two tests read `dist/main.js` (no Node `require`s, nothing newer than Safari 14).
- `npm run test:live` runs `tests/sync/live.test.ts` against real QStorage, under a throwaway prefix it deletes afterwards. Reads `QSTORAGE_*` from `.env`; skips if missing.
- Tests bundle the AWS SDK browser build like the plugin; `tests/sync/setup-dom.ts` supplies `DOMParser` via `@xmldom/xmldom` (Obsidian has it natively).
- `tests/*.js` are older standalone QStorage API probes (own `package.json`).

## Build Output

- **Dev mode**: outputs `dist/main.js` with inline sourcemaps, also copies `manifest.json` and `styles.css` to `dist/`
- **Production**: outputs minified `dist/main.js` without sourcemaps plus manifest and styles in `dist/`
- `dist/` is gitignored. The build copies `styles.css` from the repo root, so that root file is a source file, not a build artifact.

## Architecture

The plugin follows Obsidian's plugin lifecycle pattern with `AittaPlugin` ([src/main.ts](src/main.ts)) as the entry point. All source is in `src/`, TypeScript with strict mode targeting ES2020.

### Core Sync Pipeline

The sync flow is a 3-stage pipeline: **Analyze → Preview → Execute**.

1. **SyncAnalyzer** ([src/sync-analyzer.ts](src/sync-analyzer.ts)) - Three-way comparison (local vault files, remote QStorage objects, sync metadata) producing a `SyncPlan` with categorized actions (upload/download/delete/conflict/unchanged). Uses 1-second mtime tolerance for filesystem rounding.

2. **SyncPreviewModal** ([src/sync-preview-modal.ts](src/sync-preview-modal.ts)) - Shows the plan in an Obsidian modal with expandable file lists. If conflicts exist, opens `ConflictResolutionModal` before execution.

3. **SyncEngine** ([src/sync-engine.ts](src/sync-engine.ts)) - Orchestrator that wires all components together and executes the plan with concurrency limit (3 concurrent S3 operations). Handles uploads, downloads, deletions, conflict resolutions, and metadata persistence.

### Key Components

| Module | Responsibility |
|--------|---------------|
| [qstorage-client.ts](src/qstorage-client.ts) | S3Client factory with hardcoded QStorage endpoint + connection testing |
| [file-transfer.ts](src/file-transfer.ts) | All S3 operations: PutObject, GetObject, DeleteObject, HeadObject, ListObjectsV2, multipart upload (≥50MB), CopyObject for prefix migration |
| [sync-metadata.ts](src/sync-metadata.ts) | Persists `SyncState` locally in the plugin folder (`sync-state.json`), bound to one bucket + prefix. Local-only on purpose (see Sync safety rules) |
| [exclusion.ts](src/exclusion.ts) | Glob-based file exclusion with built-in defaults (workspace files, .trash) and user-configurable patterns |
| [error-handler.ts](src/error-handler.ts) | S3 error classification (auth/bucket/rate-limit/network/not-found) + `withRetry()` exponential backoff (3 retries, 1s/2s/4s) |
| [auto-sync.ts](src/auto-sync.ts) | File event listener with debouncing (3s delay, 5s max wait). Auto-pauses on conflict detection |
| [status-bar.ts](src/status-bar.ts) | Status bar widget showing sync state (synced/syncing/paused/error/not-configured) |
| [conflict-modal.ts](src/conflict-modal.ts) | UI for per-file conflict resolution (keep local/remote/newer/both) |
| [settings.ts](src/settings.ts) | Settings tab with credentials, bucket config, exclusion patterns, auto-sync toggle, force full sync, prefix migration |
| [path-names.ts](src/path-names.ts) | Canonical (NFC) file identity, on-disk folder name mapping, iCloud placeholder names |
| [logger.ts](src/logger.ts) | Console logging plus an in-memory ring buffer for the diagnostic report |
| [diagnostics.ts](src/diagnostics.ts) / [diagnostic-ui.ts](src/diagnostic-ui.ts) | Redacted diagnostic report and the settings button that copies it |
| [sync-types.ts](src/sync-types.ts) | Shared type definitions: `SyncState`, `FileMetadata`, `SyncPlan`, `SyncAction`, `ConflictResolution` |

### Data Flow

- **mtime tracking**: Local mtime comes from Obsidian's `vault.adapter.stat()`. Remote mtime is stored as S3 user metadata (`x-amz-meta-mtime`) and retrieved via `HeadObject`.
- **Metadata lifecycle**: On load → local file if it belongs to the current bucket + prefix → otherwise empty state (first-sync comparison). After sync → save local.
- **Bucket prefix**: All S3 keys are prefixed with `settings.bucketPrefix` to support multiple vaults in one bucket. Prefix migration uses `CopyObject`.

## Sync safety rules

These exist because each one was a real data-loss bug (see `.agents/reports/pre-testing-review_2026-11-28.md`):

- Never restore or share sync metadata between devices. Another device's history makes this device's missing files look deleted.
- After writing a file to the vault, record the mtime read back with `stat`, never the remote mtime.
- An edit always wins over a deletion. Local deletions follow Obsidian's Deleted files setting. Remote deletions copy to `<prefix>.trash/` first unless retention is disabled. Daily cleanup in 30-day mode checks the exact trash prefix and the object's LastModified before deleting.
- Without sync history, never overwrite: identical files are adopted into metadata, differing ones become conflicts.
- A file that cannot be checked (failed stat or HEAD) is left alone and reported, never treated as missing.
- Every destructive or overwriting action re-checks the file right before acting and skips if it changed since analysis.
- Auto-sync never executes plans with conflicts or a mass deletion (`isMassDeletion`).
- Pausing or disabling auto-sync stops queued transfers. Active file operations finish and sync history is saved before the status leaves Pausing or Stopping.
- For an in-place download overwrite, stage the incoming bytes and keep an original copy under the plugin's excluded `.pending-downloads/` directory. Before planning another sync, recover incomplete writes. If the destination differs from both versions, preserve the copies and report the recovery path. A missing Obsidian index entry alone is never enough to delete a tracked file remotely.
- All network calls go through `ObsidianHttpHandler` (Obsidian `requestUrl`, with a timeout) and the bundle is built with `platform: 'browser'`. The plugin must load on Obsidian mobile, which has no Node built-ins; `npm test` fails if `dist/main.js` requires anything but `obsidian` (run `npm run build` first).
- QStorage reads CopyObject's `CopySource` literally (no URL decoding) and rejects non-ASCII there; see `canCopyServerSide` in `file-transfer.ts`.
- Files are identified by their NFC path (`canonicalPath`): sync history, plans and comparisons. Reads, writes, HEADs and deletes use the exact on-disk name (`action.localPath`) and bucket key (`action.remotePath`). QStorage keys are byte-exact (measured 2026-11-28: the NFC spelling of an NFD key is "not found"). Two names that differ only in Unicode form are skipped and reported, never merged.
- HeadObject is skipped only for a file unchanged on this device whose listing (ETag, size, LastModified) matches the `remoteListing` stored in its sync history, so a reused mtime can only confirm "unchanged". A listing is stored only after a HEAD confirmed the synced mtime and the object is at least `LISTING_SETTLE_MS` old (QStorage's LastModified has whole-second precision: a same-second rewrite of identical bytes keeps the listing). Every `updateFileMetadata` clears it.
- A delete is never planned for a file that has an iCloud placeholder (`.name.icloud`), and an upload is skipped if fewer bytes are read than `stat` reported.
- QStorage can acknowledge a PUT and keep the old version or lose the object (measured 2026-11-30, `.agents/probes/qstorage-overwrite-probe.cjs`). Every upload is verified by HeadObject (upload-id); unconfirmed ones are retried, but only over no object, our own attempt, or the exact version the first attempt replaced, and only while the local file is unchanged. A listing never confirms an overwrite (same bytes keep the same ETag).
- A tracked file missing remotely with no trash copy or deletion record of its synced (or a later) version was lost by QStorage: re-upload it with its original remote mtime. Only when this device keeps trash and fully checked the vault within `TRASH_RECORD_TRUST_MS`, and never once the file was seen as a deletion (`remoteDeletionSeenAt`). Many at once pause auto-sync (`massLoss`). With retention off, deletions leave an empty `deletion-record` object in `.trash/` instead of nothing.
- Obsidian's index (`vault.getFiles()`) never contains a name starting with a dot. The config folder and the user's "Also sync these hidden folders" are listed from disk (`listFromDisk`); every other hidden path is excluded (`isHiddenOutOfScope`), and its existing history is paused, never deleted. A folder that cannot be listed, or a synced hidden folder missing as a whole, leaves its tracked files unreadable, never deleted. Hidden local deletions go through the adapter with Obsidian's Deleted files setting.
- Uploads never lower a file's remote mtime. A remote that goes back to an older mtime while the local file is unchanged is a conflict, never a download.
- Log through `logger` (not `console`), so lines reach the diagnostic report. Never log credentials; the report redacts them anyway (`redactSecrets`), and `diagnostics.test.ts` proves it.
- No regex lookbehind or other post-Safari-14 features in `src/`: older iOS cannot even parse the bundle. The build targets `safari14` and a test checks the bundle.

## Important Conventions

- The `obsidian` module is external (provided by the host app at runtime). Never bundle it.
- All S3 operations must use `forcePathStyle: true` (QStorage requirement).
- CSS uses Obsidian CSS variables (e.g., `var(--text-muted)`, `var(--background-modifier-error)`). Never use hardcoded colors.
- Comment references like `SYNC-01`, `META-04`, `EXCL-03`, `AUTO-05` are requirement IDs from the retired v1.0 planning docs (removed 2026-11-29, still in git history).
- Hash computation in `FileMetadata` is deferred (always empty string `''` in v1).
- This repo is meant to go public. Never commit the owner's real name, absolute user-profile paths, real account addresses, keys or device identifiers, including in fixtures, comments, logs and screenshots.

## Security Note

The `.env` file at the repo root contains QStorage credentials and is gitignored. Never read, log or expose credentials in output.

*Last updated: 2026-11-30*
