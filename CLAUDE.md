# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is **QStorage Sync**, an Obsidian plugin that syncs vault files with Quilibrium's QStorage (S3-compatible decentralized storage). The plugin uses the AWS S3 SDK against a custom endpoint (`https://qstorage.quilibrium.com`, region `q-world-1`).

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

There is no test framework configured for the main plugin. The `tests/` directory contains standalone Node.js scripts for QStorage API integration testing (run with `node tests/qstorage-test.js`), not unit tests.

## Build Output

- **Dev mode**: outputs `dist/main.js` with inline sourcemaps, also copies `manifest.json` and `styles.css` to `dist/`
- **Production**: outputs minified `dist/main.js` without sourcemaps plus manifest and styles in `dist/`
- The root `main.js` is a legacy build artifact (gitignored in spirit but present); the canonical output is in `dist/`

## Architecture

The plugin follows Obsidian's plugin lifecycle pattern with `QStorageSyncPlugin` ([src/main.ts](src/main.ts)) as the entry point. All source is in `src/`, TypeScript with strict mode targeting ES2020.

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
| [sync-metadata.ts](src/sync-metadata.ts) | Persists `SyncState` locally at `.obsidian/plugins/qstorage-sync/sync-state.json` and backs up to QStorage as `.sync-metadata.json` |
| [exclusion.ts](src/exclusion.ts) | Glob-based file exclusion with built-in defaults (workspace files, .trash) and user-configurable patterns |
| [error-handler.ts](src/error-handler.ts) | S3 error classification (auth/bucket/rate-limit/network/not-found) + `withRetry()` exponential backoff (3 retries, 1s/2s/4s) |
| [auto-sync.ts](src/auto-sync.ts) | File event listener with debouncing (3s delay, 5s max wait). Auto-pauses on conflict detection |
| [status-bar.ts](src/status-bar.ts) | Status bar widget showing sync state (synced/syncing/paused/error/not-configured) |
| [conflict-modal.ts](src/conflict-modal.ts) | UI for per-file conflict resolution (keep local/remote/newer/both) |
| [settings.ts](src/settings.ts) | Settings tab with credentials, bucket config, exclusion patterns, auto-sync toggle, force full sync, prefix migration |
| [sync-types.ts](src/sync-types.ts) | Shared type definitions: `SyncState`, `FileMetadata`, `SyncPlan`, `SyncAction`, `ConflictResolution` |

### Data Flow

- **mtime tracking**: Local mtime comes from Obsidian's `vault.adapter.stat()`. Remote mtime is stored as S3 user metadata (`x-amz-meta-mtime`) and retrieved via `HeadObject`.
- **Metadata lifecycle**: On load → try local file → fallback to QStorage backup → empty state. After sync → save local → backup to QStorage (non-blocking).
- **Bucket prefix**: All S3 keys are prefixed with `settings.bucketPrefix` to support multiple vaults in one bucket. Prefix migration uses `CopyObject`.

## Important Conventions

- The `obsidian` module is external (provided by the host app at runtime) — never bundle it
- All S3 operations must use `forcePathStyle: true` (QStorage requirement)
- CSS uses Obsidian CSS variables (e.g., `var(--text-muted)`, `var(--background-modifier-error)`) — never use hardcoded colors
- Comment references like `SYNC-01`, `META-04`, `EXCL-03`, `AUTO-05` correspond to requirement IDs from the PRD
- Hash computation in `FileMetadata` is deferred (always empty string `''` in v1)

## Security Note

The `.env` file at the repo root contains actual QStorage credentials. It is listed in `.gitignore` but was committed. Avoid exposing these in any output or logs.
