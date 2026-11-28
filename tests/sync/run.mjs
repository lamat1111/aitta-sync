// Bundles the sync tests (with a stub for the `obsidian` module, which only
// exists inside the app) and runs them with Node's built-in test runner.
import esbuild from 'esbuild';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'qstorage-sync-tests-'));
// Optional argument: test file name in this folder (default: the offline suite).
const entry = process.argv[2] || 'sync.test.ts';
const outfile = join(outDir, entry.replace(/\.ts$/, '.cjs'));

// Tests use the SDK's browser build, like the plugin itself (see
// esbuild.config.mjs), so they exercise the same code that runs on mobile.

try {
  await esbuild.build({
    entryPoints: [join(here, entry)],
    bundle: true,
    platform: 'browser',
    external: ['node:*', 'fs', 'path', 'os', 'url', 'child_process'],
    format: 'cjs',
    target: 'node18',
    outfile,
    logLevel: 'warning',
    alias: { obsidian: join(here, 'obsidian-stub.cjs') },
  });
  const run = spawnSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
