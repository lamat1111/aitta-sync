export type AutoPauseReason = 'conflicts' | 'mass-deletion';
export type SyncActivity = 'checking' | 'syncing';

export interface SyncStatusHistory {
  bucket: string;
  prefix: string;
  lastCheckedAt?: number;
  changesPending?: boolean;
  pauseReason?: AutoPauseReason;
}

export function syncStatusLabel(
  configured: boolean,
  history: SyncStatusHistory | undefined,
  paused: boolean,
  activity?: SyncActivity,
  error?: string
): string {
  if (!configured) return 'Not configured';
  if (history?.pauseReason === 'conflicts') return 'Auto-sync paused: conflicts need review';
  if (history?.pauseReason === 'mass-deletion') return 'Auto-sync paused: many deletions need review';
  if (activity) return activity === 'checking' ? 'Checking for changes…' : 'Syncing…';
  if (error) return 'Sync needs attention';
  if (paused) return 'Auto-sync paused';
  if (history?.changesPending) return 'Changes ready to review';
  return history?.lastCheckedAt ? 'Up to date' : 'Ready to sync';
}
