# Obsidian QStorage Sync Plugin

## What This Is

An Obsidian plugin that backs up and syncs vault data using Quilibrium's QStorage — an S3-compatible decentralized object storage service. It enables smart bidirectional sync across devices with privacy-first, censorship-resistant storage. Unlike traditional cloud sync, it leverages QStorage's protocol-level encryption and decentralized architecture for true data sovereignty.

## Core Value

Users can reliably sync their Obsidian vault across devices using QStorage, with full visibility and control over what gets synced — newer files always win, conflicts are surfaced for resolution, and no data is ever silently lost.

## Requirements

### Validated

<!-- Shipped and confirmed valuable. -->

(None yet — ship to validate)

### Active

<!-- Current scope. Building toward these. -->

- [ ] Configure QStorage credentials (Access Key, Secret Key, Bucket) with test connection
- [ ] Smart bidirectional sync — compare local vs remote mtimes, newer wins
- [ ] Manual "Sync Now" with preview modal showing uploads, downloads, conflicts
- [ ] Conflict detection and resolution (Keep Local / Keep Remote / Keep Newer / Keep Both)
- [ ] "Keep Both" creates conflict copy with full timestamp: `filename-conflict-YYYY-MM-DDTHH-MM-SS.ext`
- [ ] Optional auto-sync on file change with debouncing (3s inactivity, trigger within 5s)
- [ ] Pause/resume auto-sync with persistent state
- [ ] File exclusion patterns (glob) with sensible defaults
- [ ] Sync metadata tracking (sync-state.json) with QStorage backup
- [ ] Sync state file excluded programmatically (not as user-visible pattern)
- [ ] Status bar indicator (Synced / Syncing / Paused / Error / Not configured)
- [ ] Error handling with retry (3 attempts, exponential backoff) and isolated file errors
- [ ] Force Full Sync to re-analyze all files
- [ ] Bucket prefix support with migration tool
- [ ] Multipart upload for files >= 50MB
- [ ] Store file mtime in S3 object metadata (`x-amz-meta-mtime`)
- [ ] Desktop (Windows, macOS, Linux) and mobile (iOS, Android) compatibility

### Out of Scope

<!-- Explicit boundaries. Includes reasoning to prevent re-adding. -->

- Smart merge conflict resolution for markdown — too complex for MVP, user resolves manually
- Client-side end-to-end encryption — rely on QStorage protocol encryption
- Multi-vault support — single vault per plugin instance
- Object versioning / version history — defer to Phase 2
- Bandwidth optimization (delta sync, compression) — defer to Phase 2
- Mobile-specific optimizations — test on mobile but don't optimize yet
- Sync scheduling (hourly, daily) — only auto-sync on change or manual
- Soft delete / trash for remote deletions — deletions are immediate
- Sync analytics / usage statistics — not needed for MVP
- File size limits enforcement — no max file size
- Automatic bucket creation — must exist before setup
- Multiple QStorage accounts — one account per plugin instance
- Forking existing plugins — building from scratch

## Context

- **QStorage** is S3-compatible with AWS Signature V4 auth. Endpoint: `https://qstorage.quilibrium.com`, region: `q-world-1`, requires `forcePathStyle: true`.
- **API testing complete** (2026-02-12): Custom metadata (`x-amz-meta-mtime`) works, HeadObject works, multipart upload works with 5MB parts, no rate limiting detected at 4.5 req/s, path-style URLs required.
- **Obsidian plugin ecosystem**: Uses TypeScript, esbuild bundler, Obsidian API (`Plugin`, `Setting`, `Modal`, `Notice`, vault event listeners, `saveData`/`loadData`).
- **AWS SDK**: Using `@aws-sdk/client-s3` v3 for all S3 operations.
- Existing API test scripts in workspace confirm QStorage compatibility — not plugin code.

## Constraints

- **Tech stack**: TypeScript + esbuild + @aws-sdk/client-s3 v3 — standard Obsidian plugin toolchain
- **S3 config**: Must use `forcePathStyle: true`, custom endpoint, `q-world-1` region
- **Platform**: Must work on Obsidian desktop (Electron/Node.js) and mobile (WebView) — AWS SDK v3 supports both
- **Concurrency**: Limit to 3 concurrent uploads to avoid overwhelming network
- **Performance**: No UI thread blocking — all sync operations async
- **Credentials**: Stored via Obsidian's `saveData()`, never logged or included in error messages

## Key Decisions

<!-- Decisions that constrain future work. Add throughout project lifecycle. -->

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Smart bidirectional sync (no manual direction) | Simpler UX, newer file always wins | — Pending |
| esbuild bundler | Standard Obsidian plugin toolchain, fast builds | — Pending |
| @aws-sdk/client-s3 v3 | Official SDK, works in browser + Node.js, S3-compatible | — Pending |
| `forcePathStyle: true` | Required by QStorage (confirmed via API testing) | ✓ Good |
| `x-amz-meta-mtime` for timestamps | Confirmed working via API testing | ✓ Good |
| 5MB multipart upload parts | AWS default, confirmed working via API testing | ✓ Good |
| No rate limiting mitigation | No rate limiting detected at 4.5 req/s | ✓ Good |
| Conflict copy uses full timestamp | Handles multiple conflicts per day: `file-conflict-YYYY-MM-DDTHH-MM-SS.ext` | — Pending |
| Sync state excluded programmatically | Not a user-visible exclusion pattern, handled in code | — Pending |
| Auto-sync disabled by default | Safety — user must opt in | — Pending |
| No file size limits | Even on mobile, no enforcement for Phase 1 | — Pending |
| Deletions are immediate | Files in .trash treated as deleted, remote copies removed | — Pending |

---
*Last updated: 2026-02-12 after initialization*
