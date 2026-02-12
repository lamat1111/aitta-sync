# Obsidian QStorage Sync Plugin

## What This Is

An Obsidian plugin that syncs vault data bidirectionally using Quilibrium's QStorage — an S3-compatible decentralized object storage service. Features smart mtime-based sync with conflict resolution, auto-sync with debouncing, file exclusion patterns, multipart upload for large files, and comprehensive error handling with retry logic.

## Core Value

Users can reliably sync their Obsidian vault across devices using QStorage, with full visibility and control over what gets synced — newer files always win, conflicts are surfaced for resolution, and no data is ever silently lost.

## Requirements

### Validated

- ✓ Configure QStorage credentials (Access Key, Secret Key, Bucket) with test connection — v1.0
- ✓ Smart bidirectional sync — compare local vs remote mtimes, newer wins — v1.0
- ✓ Manual "Sync Now" with preview modal showing uploads, downloads, conflicts — v1.0
- ✓ Conflict detection and resolution (Keep Local / Keep Remote / Keep Newer / Keep Both) — v1.0
- ✓ "Keep Both" creates conflict copy with full timestamp: `filename-conflict-YYYY-MM-DDTHH-MM-SS.ext` — v1.0
- ✓ Optional auto-sync on file change with debouncing (3s inactivity, trigger within 5s) — v1.0
- ✓ Pause/resume auto-sync with persistent state — v1.0
- ✓ File exclusion patterns (glob) with sensible defaults — v1.0
- ✓ Sync metadata tracking (sync-state.json) with QStorage backup — v1.0
- ✓ Sync state file excluded programmatically (not as user-visible pattern) — v1.0
- ✓ Status bar indicator (Synced / Syncing / Paused / Error / Not configured) — v1.0
- ✓ Error handling with retry (3 attempts, exponential backoff) and isolated file errors — v1.0
- ✓ Force Full Sync to re-analyze all files — v1.0
- ✓ Bucket prefix support with migration tool — v1.0
- ✓ Multipart upload for files >= 50MB — v1.0
- ✓ Store file mtime in S3 object metadata (`x-amz-meta-mtime`) — v1.0
- ✓ Desktop (Windows, macOS, Linux) and mobile (iOS, Android) compatibility — v1.0

### Active

(None — define with `/gsd:new-milestone`)

### Out of Scope

- Smart merge conflict resolution for markdown — too complex for MVP, user resolves manually
- Client-side end-to-end encryption — rely on QStorage protocol encryption
- Multi-vault support — single vault per plugin instance
- Object versioning / version history — potential v2 feature
- Bandwidth optimization (delta sync, compression) — potential v2 feature
- Mobile-specific optimizations — test on mobile but don't optimize yet
- Sync scheduling (hourly, daily) — only auto-sync on change or manual
- Soft delete / trash for remote deletions — deletions are immediate
- Sync analytics / usage statistics — not needed for MVP
- File size limits enforcement — no max file size
- Automatic bucket creation — must exist before setup
- Multiple QStorage accounts — one account per plugin instance
- Forking existing plugins — building from scratch

## Context

Shipped v1.0 with 3,913 LOC TypeScript across 47 files.
Tech stack: TypeScript, esbuild, @aws-sdk/client-s3 v3, Obsidian API.
QStorage endpoint: `https://qstorage.quilibrium.com`, region: `q-world-1`, `forcePathStyle: true`.
All 87 detailed requirements satisfied. Audit passed with 8/8 E2E user flows verified.

## Constraints

- **Tech stack**: TypeScript + esbuild + @aws-sdk/client-s3 v3 — standard Obsidian plugin toolchain
- **S3 config**: Must use `forcePathStyle: true`, custom endpoint, `q-world-1` region
- **Platform**: Must work on Obsidian desktop (Electron/Node.js) and mobile (WebView) — AWS SDK v3 supports both
- **Concurrency**: Limit to 3 concurrent uploads to avoid overwhelming network
- **Performance**: No UI thread blocking — all sync operations async
- **Credentials**: Stored via Obsidian's `saveData()`, never logged or included in error messages

## Key Decisions

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Smart bidirectional sync (no manual direction) | Simpler UX, newer file always wins | ✓ Good |
| esbuild bundler | Standard Obsidian plugin toolchain, fast builds | ✓ Good |
| @aws-sdk/client-s3 v3 | Official SDK, works in browser + Node.js, S3-compatible | ✓ Good |
| `forcePathStyle: true` | Required by QStorage (confirmed via API testing) | ✓ Good |
| `x-amz-meta-mtime` for timestamps | Confirmed working via API testing | ✓ Good |
| 5MB multipart upload parts | AWS default, confirmed working via API testing | ✓ Good |
| No rate limiting mitigation | No rate limiting detected at 4.5 req/s | ✓ Good |
| Conflict copy uses full timestamp | Handles multiple conflicts per day | ✓ Good |
| Sync state excluded programmatically | Not a user-visible exclusion pattern, handled in code | ✓ Good |
| Auto-sync disabled by default | Safety — user must opt in | ✓ Good |
| Deletions are immediate | Files in .trash treated as deleted, remote copies removed | ✓ Good |
| Lightweight glob matcher over micromatch | Avoid bundle bloat, custom implementation sufficient | ✓ Good |
| Three-way comparison for conflict detection | Local vs remote vs metadata — accurate conflict identification | ✓ Good |
| Re-upload on remote deletion | Safety first, avoid silent data loss in v1 | ✓ Good |
| 1-second mtime tolerance | Handles filesystem rounding differences | ✓ Good |
| Two-click confirmation for Force Full Sync | Balances safety with UX | ✓ Good |
| Migration does NOT delete old prefix | Safer to let users verify and delete manually | ✓ Good |
| Exponential backoff (1s, 2s, 4s) | Industry standard for transient error handling | ✓ Good |
| Per-file error isolation | One failed file doesn't block entire sync | ✓ Good |
| 3s debounce / 5s max wait for auto-sync | Balances responsiveness with efficiency | ✓ Good |
| Auto-pause on conflict during auto-sync | Prevents silent overwrites | ✓ Good |

---
*Last updated: 2026-02-12 after v1.0 milestone*
