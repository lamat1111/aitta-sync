export type AutoPauseReason = 'conflicts' | 'mass-deletion' | 'remote-missing';
export type SyncActivity = 'checking' | 'syncing' | 'pausing' | 'stopping';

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
  if (activity === 'checking') return 'Checking vault and QStorage…';
  if (activity === 'pausing') return 'Pausing…';
  if (activity === 'stopping') return 'Stopping…';
  if (activity) return 'Syncing…';
  if (error) return 'Sync needs attention';
  if (history?.pauseReason === 'conflicts') return 'Auto-sync paused: conflicts need review';
  if (history?.pauseReason === 'mass-deletion') return 'Auto-sync paused: many deletions need review';
  if (history?.pauseReason === 'remote-missing') return 'Auto-sync paused: files missing from QStorage need review';
  if (paused) return 'Auto-sync paused';
  if (history?.changesPending) return 'Changes ready to review';
  return history?.lastCheckedAt ? 'Up to date' : 'Ready to sync';
}
