---
phase: 04-auto-sync-resilience
plan: 01
subsystem: error-handling-status-bar
tags: [error-handling, retry-logic, status-bar, ui-feedback, resilience]
dependency_graph:
  requires: [phase-02-sync-core, phase-03-manual-sync-ui]
  provides: [error-handler, status-bar-component, sync-status-types]
  affects: []
tech_stack:
  added: []
  patterns: [exponential-backoff, error-classification, per-file-isolation]
key_files:
  created:
    - src/error-handler.ts
    - src/status-bar.ts
  modified:
    - src/sync-types.ts
decisions:
  - "Exponential backoff uses 1s, 2s, 4s delays (baseDelay * 2^attempt)"
  - "Non-retryable errors (auth, bucket not found, file not found) fail immediately without retries"
  - "Per-file error isolation allows other files to continue syncing when one fails"
  - "Status bar click handler uses callback pattern for settings navigation"
  - "Last sync time formatted as 'at HH:MM' for compact display"
metrics:
  duration_minutes: 2.1
  tasks_completed: 2
  files_created: 2
  files_modified: 1
  commits: 2
  completed_at: "2026-02-12"
---

# Phase 04 Plan 01: Error Handler & Status Bar Summary

**One-liner:** Retry logic with exponential backoff (1s/2s/4s), S3 error classification (auth/bucket/rate-limit/network/not-found), per-file error isolation, and 5-state status bar component (synced/syncing/paused/error/not-configured)

## What Was Built

Created foundational utilities for auto-sync resilience:

1. **Error Handler (`src/error-handler.ts`):**
   - `withRetry()` - exponential backoff retry with 3 attempts (1s, 2s, 4s delays)
   - `classifyS3Error()` - categorizes errors into 6 types with retryability flags
   - `executeWithIsolatedErrors()` - per-file error isolation for batch operations
   - `getActionableMessage()` - user-friendly guidance for each error type
   - Full console logging with error details for debugging

2. **Status Bar Component (`src/status-bar.ts`):**
   - `SyncStatusBar` class manages Obsidian status bar item
   - 5 states: synced (with timestamp), syncing (with optional file), paused, error (with detail), not-configured
   - Click handler opens settings (callback-based for flexibility)
   - `formatLastSyncTime()` formats timestamps as "at HH:MM"
   - Proper lifecycle with destroy() method

3. **Extended Types (`src/sync-types.ts`):**
   - `SyncStatus` type for status bar states

## Tasks Completed

| Task | Name | Commit | Files |
|------|------|--------|-------|
| 1 | Error handler with retry logic and S3 error classification | 4151528 | src/error-handler.ts |
| 2 | Status bar component and extended type definitions | 6066494 | src/status-bar.ts, src/sync-types.ts |

## Key Implementation Details

**Error Classification Logic:**
- Auth errors: AccessDenied, InvalidAccessKeyId, SignatureDoesNotMatch, 403 → non-retryable
- Bucket not found: NoSuchBucket, 404 with bucket context → non-retryable
- Rate limit: 429, SlowDown, Throttling → retryable
- Network errors: NetworkError, ECONNREFUSED, ETIMEDOUT, fetch failed → retryable
- Not found: NoSuchKey, 404 → non-retryable (file level)
- Unknown: all others → retryable (safe default)

**Retry Behavior:**
- Default: 3 retries with 1s, 2s, 4s exponential backoff
- Non-retryable errors throw immediately (no wasted retries)
- Retry callback for logging/UI updates
- Compatible with both Node.js and browser environments

**Status Bar States:**
- `not-configured`: Initial state, prompts user to configure
- `synced`: Shows "at HH:MM" timestamp
- `syncing`: Shows optional current file being processed
- `paused`: Auto-sync temporarily stopped by user
- `error`: Shows brief error description

## Verification Results

✅ Build passes with no TypeScript errors
✅ All exports present: `withRetry`, `classifyS3Error`, `S3ErrorType`, `executeWithIsolatedErrors`, `getActionableMessage`
✅ Status bar component exports `SyncStatusBar`
✅ `SyncStatus` type exported from sync-types.ts
✅ No existing functionality broken

## Deviations from Plan

None - plan executed exactly as written.

## Dependencies

**Provided for downstream plans:**
- Plan 04-02 (Auto-Sync Engine) will use `withRetry()` to wrap S3 operations
- Plan 04-03 (Integration Wiring) will instantiate `SyncStatusBar` in main.ts and connect to sync engine events

**Dependency verification:**
- Error handler imports `@aws-sdk/client-s3` types implicitly via error inspection
- Status bar imports Obsidian Plugin type (already available)

## Success Criteria Met

✅ Error handler provides 3-retry exponential backoff (1s, 2s, 4s) with early termination for non-retryable errors
✅ Error classifier covers auth, bucket not found, rate limit, network, not found, and unknown
✅ Per-file error isolation allows other files to continue syncing
✅ Status bar displays all 5 states with appropriate text
✅ Status bar click handler ready for settings callback
✅ All new files compile cleanly with existing codebase

## Next Steps

Plan 04-02 will build the auto-sync engine using these error handling utilities, and Plan 04-03 will wire the status bar into main.ts with settings UI controls.

## Self-Check

Verifying all claimed artifacts exist:

**Files:**
- ✅ FOUND: src/error-handler.ts
- ✅ FOUND: src/status-bar.ts

**Commits:**
- ✅ FOUND: 4151528
- ✅ FOUND: 6066494

**Result: PASSED** - All claimed files and commits verified.
