import esbuild from 'esbuild';
import process from 'process';
import builtins from 'builtin-modules';
import { copyFileSync, mkdirSync } from 'fs';

const banner = `/*
THIS IS A GENERATED FILE. DO NOT EDIT.
*/
`;

const prod = process.argv[2] === 'production';

// Ensure dist folder exists
mkdirSync('dist', { recursive: true });

const context = await esbuild.context({
  banner: {
    js: banner,
  },
  entryPoints: ['src/main.ts'],
  bundle: true,
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
    ...builtins
  ],
  format: 'cjs',
  // Safari 14 = the oldest iOS WebKit we design for; esbuild lowers newer syntax.
  target: ['es2020', 'safari14'],
  logLevel: 'info',
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  outfile: 'dist/main.js',
  minify: prod,
  // Browser build of the AWS SDK: no Node built-ins, so it also loads on mobile.
  // Network calls go through Obsidian's requestUrl (src/obsidian-http-handler.ts).
  platform: 'browser',
});

// Copy manifest and styles to dist
function copyAssets() {
  copyFileSync('manifest.json', 'dist/manifest.json');
  copyFileSync('styles.css', 'dist/styles.css');
  console.log('✓ Copied manifest.json and styles.css to dist/');
}

if (prod) {
  await context.rebuild();
  copyAssets();
  process.exit(0);
} else {
  await context.watch();
  copyAssets();
}
