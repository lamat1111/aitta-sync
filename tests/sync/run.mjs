// Bundles the sync tests (with a stub for the `obsidian` module, which only
// exists inside the app) and runs them with Node's built-in test runner.
import esbuild from 'esbuild';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'aitta-tests-'));
// Optional argument: test file name in this folder. Default: every offline
// suite (*.test.ts except live.test.ts, which needs real QStorage).
const entries = process.argv[2]
  ? [process.argv[2]]
  : readdirSync(here).filter(f => f.endsWith('.test.ts') && f !== 'live.test.ts').sort();

// Tests use the SDK's browser build, like the plugin itself (see
// esbuild.config.mjs), so they exercise the same code that runs on mobile.

try {
  await esbuild.build({
    entryPoints: entries.map(e => join(here, e)),
    bundle: true,
    platform: 'browser',
    external: ['node:*', 'fs', 'path', 'os', 'url', 'child_process', 'module'],
    format: 'cjs',
    target: 'node18',
    outdir: outDir,
    outExtension: { '.js': '.cjs' },
    logLevel: 'warning',
    alias: { obsidian: join(here, 'obsidian-stub.cjs') },
  });
  const outfiles = entries.map(e => join(outDir, e.replace(/\.ts$/, '.cjs')));
  // Live runs talk to real QStorage, whose retries make them much slower.
  const timeout = entries.includes('live.test.ts') ? 20 * 60_000 : 60_000;
  const run = spawnSync(process.execPath, ['--test', `--test-timeout=${timeout}`, '--test-force-exit', ...outfiles], { stdio: 'inherit' });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
