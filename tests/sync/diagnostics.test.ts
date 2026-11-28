/**
 * Diagnostic report and plugin log: what beta testers paste into public
 * issues must never contain credentials. Run with `npm test`.
 */
import './setup-dom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDiagnosticReport, redactSecrets } from '../../src/diagnostics';
import { collectDiagnosticReport } from '../../src/diagnostic-ui';
import { logger, recentLogLines, clearLog, MAX_LOG_LINES } from '../../src/logger';
import { DEFAULT_SETTINGS } from '../../src/settings';
import { FakeS3, FakeVault, makeDevice, sync, tick } from './fakes';
import { retryDefaults } from '../../src/error-handler';

retryDefaults.baseDelay = 1; // failing uploads are retried; keep the suite fast

// Invented, credential-shaped values.
const ACCESS_KEY = 'QSTESTACCESSKEY0001';
const SECRET = 'tEsT/secret+Key=NotReal0123456789abcdef';
const BUCKET = 'my-private-bucket';

const settings = {
  ...DEFAULT_SETTINGS,
  accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, bucketName: BUCKET, bucketPrefix: 'my-vault-name/',
  autoSyncEnabled: true, excludePatterns: '*.tmp\n\nvideos/**',
};

const secretLogLines = [
  `2026-11-28T10:00:00.000Z ERROR upload failed: SignatureDoesNotMatch for key ${ACCESS_KEY}`,
  `2026-11-28T10:00:01.000Z ERROR config {"accessKeyId":"${ACCESS_KEY}","secretAccessKey":"${SECRET}"}`,
  '2026-11-28T10:00:02.000Z WARN authorization: AWS4-HMAC-SHA256 Credential=OTHERKEY123/20261128/q-world-1/s3/aws4_request, SignedHeaders=host, Signature=abcdef0123456789',
  'https://qstorage.example/b/k?X-Amz-Credential=OTHERKEY123%2F2026&X-Amz-Signature=deadbeef&X-Amz-Security-Token=tok123',
  `secret_access_key = ${'z'.repeat(20)}`,
  `Bucket '${BUCKET}' not found`,
  'HEAD my-vault-name/notes/a.md failed: NoSuchKey',
  '2026-11-28T10:00:03.000Z INFO Auto-sync finished: 1 uploaded (notes/Città.md)',
];

test('diagnostic report: contains what a bug report needs and no credentials', () => {
  const report = buildDiagnosticReport({
    pluginVersion: '1.2.3',
    obsidianVersion: '1.7.3',
    platform: { isMobile: true, isIosApp: true, isPhone: true, isDesktop: false },
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)',
    settings,
    engineReady: true,
    autoSyncState: 'running',
    lastSync: { at: Date.UTC(2026, 10, 28, 10), trigger: 'auto', summary: '1 uploaded' },
    logLines: secretLogLines,
    now: Date.UTC(2026, 10, 28, 11),
  });

  for (const leaked of [ACCESS_KEY, SECRET, BUCKET, 'my-vault-name', 'OTHERKEY123', 'abcdef0123456789', 'deadbeef', 'tok123', 'z'.repeat(20)]) {
    assert.equal(report.includes(leaked), false, `report leaks ${leaked}`);
  }
  // Parts of the secret must not survive either (e.g. split around "/" or "+").
  assert.equal(report.includes('NotReal0123456789'), false);

  assert.match(report, /Plugin version: 1\.2\.3/);
  assert.match(report, /Obsidian version: 1\.7\.3/);
  assert.match(report, /Platform: isMobile, isIosApp, isPhone/);
  assert.match(report, /iPhone OS 17_5/);
  assert.match(report, /Access key: set, secret key: set, bucket: set, prefix: set/);
  assert.match(report, /Auto-sync: on \(running\)/);
  assert.match(report, /User exclude patterns: 2/);
  assert.match(report, /2026-11-28T10:00:00\.000Z \(auto\): 1 uploaded/);
  assert.match(report, /Recent log \(8 lines\)/);
  assert.match(report, /notes\/Città\.md/, 'file names stay readable');
});

test('redaction: exact values, request signatures and key fields', () => {
  assert.equal(redactSecrets(`a ${SECRET} b ${SECRET}`, [SECRET]), 'a [redacted] b [redacted]');
  assert.equal(redactSecrets('short abc', ['abc']), 'short abc', 'values under 4 characters are not treated as secrets');
  assert.equal(redactSecrets('x', ['  ', '']), 'x');
  assert.doesNotMatch(redactSecrets('"Authorization": "AWS4-HMAC-SHA256 Credential=K/1, Signature=ff"', []), /Credential=K|ff"/);
  assert.match(redactSecrets('accessKeyId: AKIAXYZ123', []), /accessKeyId: \[redacted\]/);
});

test('plugin log: keeps the newest lines, formats errors without their raw response', () => {
  clearLog();
  for (let i = 0; i < MAX_LOG_LINES + 25; i++) logger.info(`line ${i}`);
  const all = recentLogLines(MAX_LOG_LINES + 100);
  assert.equal(all.length, MAX_LOG_LINES);
  assert.match(all[0], /line 25$/);
  assert.equal(recentLogLines(50).length, 50);
  assert.match(recentLogLines(1)[0], new RegExp(`INFO line ${MAX_LOG_LINES + 24}$`));

  const err = Object.assign(new Error('denied'), {
    name: 'AccessDenied',
    $response: { headers: { authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/x` } },
  });
  logger.error('upload failed for a.md:', err, { size: 3 });
  const last = recentLogLines(1)[0];
  assert.match(last, /ERROR upload failed for a\.md: AccessDenied: denied \{"size":3\}$/);
  assert.equal(last.includes(ACCESS_KEY), false);
  clearLog();
});

test('sync failures reach the log, and the report from a real plugin state is redacted', async () => {
  clearLog();
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('a.md', 'a');
  const A = await makeDevice(s3, vault);
  s3.putDown = true;
  const { result } = await sync(A); tick();
  assert.equal(result.errors.length, 1);
  assert.ok(recentLogLines().some(l => /ERROR upload failed for a\.md/.test(l)), 'failure logged');

  const plugin: any = {
    manifest: { version: '9.9.9' },
    settings,
    syncEngine: A,
    autoSyncManager: { isEnabled: () => true, isPaused: () => true, getAutoPauseReason: () => 'conflicts' },
    lastSync: { at: 0, trigger: 'manual', summary: `failed with ${SECRET}` },
  };
  const report = collectDiagnosticReport(plugin);
  assert.match(report, /Plugin version: 9\.9\.9/);
  assert.match(report, /Auto-sync: on \(paused \(conflicts\)\)/);
  assert.match(report, /upload failed for a\.md/);
  assert.equal(report.includes(SECRET), false);
  assert.equal(report.includes(ACCESS_KEY), false);
  clearLog();
});
