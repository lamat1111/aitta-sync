# Roadmap: Obsidian QStorage Sync Plugin

## Overview

Build a reliable bidirectional sync plugin from scratch: start with plugin scaffolding and QStorage connection, implement the core sync engine with mtime comparison and metadata tracking, add manual sync UI with conflict resolution, then layer on auto-sync automation and robust error handling. Each phase delivers a coherent, testable capability.

## Phases

**Phase Numbering:**
- Integer phases (1, 2, 3): Planned milestone work
- Decimal phases (2.1, 2.2): Urgent insertions (marked with INSERTED)

Decimal phases appear between their surrounding integers in numeric order.

- [x] **Phase 1: Foundation & Configuration** - Plugin scaffolding and QStorage connection
- [x] **Phase 2: Core Sync Engine** - Bidirectional sync logic with metadata tracking
- [x] **Phase 3: Manual Sync UI** - Preview modal and conflict resolution workflow
- [x] **Phase 4: Auto-Sync & Resilience** - Automation, status indicators, and error handling

## Phase Details

### Phase 1: Foundation & Configuration
**Goal**: Plugin can connect to QStorage and persist user credentials
**Depends on**: Nothing (first phase)
**Requirements**: CONF-01, CONF-02, CONF-03, CONF-04, CONF-05, CONF-06, CONF-07, CONF-08
**Success Criteria** (what must be TRUE):
  1. User can install the plugin in Obsidian and open settings panel
  2. User can enter QStorage credentials and optional bucket prefix
  3. User can click "Test Connection" and see specific success/failure messages
  4. Credentials persist across Obsidian restarts
  5. Settings show QStorage endpoint/region info and links to documentation
**Plans:** 1 plan

Plans:
- [x] 01-01-PLAN.md — Plugin scaffolding, settings panel, and QStorage Test Connection

### Phase 2: Core Sync Engine
**Goal**: Plugin can intelligently determine which files to upload, download, or mark as conflicts
**Depends on**: Phase 1
**Requirements**: SYNC-01, SYNC-02, SYNC-03, SYNC-04, SYNC-05, SYNC-06, SYNC-07, SYNC-08, SYNC-09, SYNC-10, SYNC-11, SYNC-12, SYNC-13, SYNC-14, META-01, META-02, META-03, META-04, META-05, META-06, EXCL-01, EXCL-02, EXCL-03, EXCL-04, EXCL-05, EXCL-06, EXCL-07
**Success Criteria** (what must be TRUE):
  1. Plugin correctly identifies new local files and queues them for upload
  2. Plugin correctly identifies new remote files and queues them for download
  3. Plugin detects when both local and remote versions changed (conflict)
  4. Plugin uploads small files (<50MB) via PutObject and large files via multipart upload
  5. Plugin stores and retrieves mtime in S3 object metadata
  6. Sync metadata persists locally and backs up to QStorage
  7. Excluded files (workspace.json, .trash/, custom patterns) never sync
**Plans:** 3 plans

Plans:
- [x] 02-01-PLAN.md — Sync types, metadata persistence, and file exclusion engine
- [x] 02-02-PLAN.md — File transfer operations with multipart upload support
- [x] 02-03-PLAN.md — Sync analyzer, sync engine orchestration, and plugin wiring

### Phase 3: Manual Sync UI
**Goal**: User can manually trigger sync, preview changes, and resolve conflicts
**Depends on**: Phase 2
**Requirements**: MSYN-01, MSYN-02, MSYN-03, MSYN-04, MSYN-05, MSYN-06, MSYN-07, MSYN-08, MSYN-09, CONF-R01, CONF-R02, CONF-R03, CONF-R04, CONF-R05, CONF-R06, CONF-R07, CONF-R08, CONF-R09, ADVN-01, ADVN-02, ADVN-03, ADVN-04, ADVN-05, ADVN-06, ADVN-07
**Success Criteria** (what must be TRUE):
  1. User can click "Sync Now" and see preview modal showing uploads/downloads/conflicts counts
  2. User can expand sections to see individual file paths
  3. User can cancel before changes execute
  4. User sees progress indicator during sync with current file name
  5. When conflicts exist, user sees conflict resolution modal with Keep Local/Remote/Newer/Both options
  6. "Keep Both" creates conflict copy with timestamp: filename-conflict-YYYY-MM-DDTHH-MM-SS.ext
  7. After sync completes, user sees summary notification: "X uploaded, Y downloaded"
  8. User can force full sync from Advanced settings (clears metadata and re-analyzes)
  9. User can migrate files when changing bucket prefix
**Plans:** 3 plans

Plans:
- [x] 03-01-PLAN.md — Sync preview modal with progress, ribbon icon, and settings button
- [x] 03-02-PLAN.md — Conflict resolution modal and sync flow integration
- [x] 03-03-PLAN.md — Advanced operations: force full sync and prefix migration

### Phase 4: Auto-Sync & Resilience
**Goal**: Plugin can automatically sync on file changes with robust error handling and status visibility
**Depends on**: Phase 3
**Requirements**: AUTO-01, AUTO-02, AUTO-03, AUTO-04, AUTO-05, AUTO-06, AUTO-07, AUTO-08, AUTO-09, PAUS-01, PAUS-02, PAUS-03, PAUS-04, PAUS-05, PAUS-06, STAT-01, STAT-02, STAT-03, STAT-04, STAT-05, ERRH-01, ERRH-02, ERRH-03, ERRH-04, ERRH-05, ERRH-06, ERRH-07
**Success Criteria** (what must be TRUE):
  1. User can enable auto-sync toggle (disabled by default) and it persists across restarts
  2. When auto-sync enabled, file changes trigger sync after 3s debounce within 5s max
  3. Auto-sync skips preview modal and executes directly
  4. Conflicts during auto-sync pause sync and show notification
  5. User can pause/resume auto-sync and state persists across restarts
  6. Status bar shows current state: Synced/Syncing/Paused/Error/Not configured
  7. Clicking status bar opens settings
  8. Network errors retry 3 times with exponential backoff (1s, 2s, 4s)
  9. File-specific errors don't block other files from syncing
  10. Error messages are specific (auth errors, bucket not found, etc.) with actionable guidance
**Plans:** 3 plans

Plans:
- [x] 04-01-PLAN.md — Error handling with retry logic, status bar component, and extended types
- [x] 04-02-PLAN.md — Auto-sync manager with debouncing, pause/resume, and sync engine retry integration
- [x] 04-03-PLAN.md — Full integration wiring into main plugin lifecycle and settings UI

## Progress

**Execution Order:**
Phases execute in numeric order: 1 -> 2 -> 3 -> 4

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 1. Foundation & Configuration | 1/1 | Complete | 2026-02-12 |
| 2. Core Sync Engine | 3/3 | Complete | 2026-02-12 |
| 3. Manual Sync UI | 3/3 | Complete | 2026-02-12 |
| 4. Auto-Sync & Resilience | 3/3 | Complete | 2026-02-12 |
