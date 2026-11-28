/**
 * Diagnostic report for beta testers: everything needed to understand a sync
 * problem on a device we cannot debug directly, and nothing that grants
 * access to the bucket. Testers paste it into a public issue.
 */

import type { QStorageSyncSettings } from './settings';

export interface LastSyncInfo {
  at: number;
  trigger: 'manual' | 'auto';
  summary: string;
}

export interface DiagnosticInput {
  pluginVersion: string;
  obsidianVersion: string;
  platform: Record<string, boolean>;
  userAgent: string;
  settings: QStorageSyncSettings;
  engineReady: boolean;
  autoSyncState: string;
  lastSync: LastSyncInfo | null;
  logLines: string[];
  now: number;
}

const REDACTED = '[redacted]';

/**
 * Remove credentials from free text. Exact secret values are replaced first
 * (they can appear anywhere, e.g. inside a pasted error), then anything shaped
 * like AWS request signing material.
 */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  const values = secrets.map(s => s.trim()).filter(s => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const value of values) {
    out = out.split(value).join(REDACTED);
  }
  return out
    .replace(/AWS4-HMAC-SHA256[^\n"']*/g, `AWS4-HMAC-SHA256 ${REDACTED}`)
    .replace(/(X-Amz-(?:Credential|Signature|Security-Token)=)[^&\s"']+/gi, `$1${REDACTED}`)
    .replace(/((?:Credential|Signature)=)[^,\s"'&]+/g, `$1${REDACTED}`)
    .replace(/("?(?:authorization|x-amz-security-token)"?\s*[:=]\s*"?)[^"\n,}]+/gi, `$1${REDACTED}`)
    .replace(/("?(?:secretAccessKey|accessKeyId|secret_access_key|access_key_id|sessionToken)"?\s*[:=]\s*"?)[^"\s,}]+/gi, `$1${REDACTED}`);
}

export function buildDiagnosticReport(input: DiagnosticInput): string {
  const s = input.settings;
  const set = (value: string) => (value.trim() ? 'set' : 'not set');
  const platform = Object.entries(input.platform).filter(([, v]) => v).map(([k]) => k).join(', ') || 'unknown';
  const userPatterns = s.excludePatterns.split('\n').filter(p => p.trim() !== '').length;
  const last = input.lastSync
    ? `${new Date(input.lastSync.at).toISOString()} (${input.lastSync.trigger}): ${input.lastSync.summary}`
    : 'none since Obsidian started';

  const lines = [
    '## QStorage Sync diagnostic report',
    '',
    `Generated: ${new Date(input.now).toISOString()}`,
    `Plugin version: ${input.pluginVersion}`,
    `Obsidian version: ${input.obsidianVersion}`,
    `Platform: ${platform}`,
    `User agent: ${input.userAgent || 'unknown'}`,
    '',
    '### Settings (no keys, no bucket name or prefix)',
    `Access key: ${set(s.accessKeyId)}, secret key: ${set(s.secretAccessKey)}, bucket: ${set(s.bucketName)}, prefix: ${set(s.bucketPrefix)}`,
    `Sync engine ready: ${input.engineReady ? 'yes' : 'no'}`,
    `Auto-sync: ${s.autoSyncEnabled ? 'on' : 'off'} (${input.autoSyncState}), check interval: ${s.pullIntervalMinutes} min`,
    `User exclude patterns: ${userPatterns}`,
    '',
    '### Last sync',
    last,
    '',
    `### Recent log (${input.logLines.length} lines)`,
    '```',
    ...input.logLines,
    '```',
  ];

  // Bucket name and prefix (often the vault name) are not credentials, but
  // they are private and not needed to debug a sync.
  const prefix = s.bucketPrefix.trim().replace(/^\/+|\/+$/g, '');
  return redactSecrets(lines.join('\n'), [s.accessKeyId, s.secretAccessKey, s.bucketName, prefix]);
}
