/**
 * iOS readiness without an iPhone: Unicode file names (NFC/NFD), iCloud
 * placeholders, app suspension, and the WebKit feature floor of the bundle.
 * Run with `npm test`.
 */
import './setup-dom';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S3Client } from '@aws-sdk/client-s3';
import { FakeS3, FakeVault, makeDevice, sync, count, tick, clock, NO_CHANGES } from './fakes';
import { canonicalPath, icloudPlaceholderPath, FolderNames } from '../../src/path-names';
import { ObsidianHttpHandler } from '../../src/obsidian-http-handler';
import { retryDefaults } from '../../src/error-handler';
import { AutoSyncManager } from '../../src/auto-sync';
import { ExclusionEngine } from '../../src/exclusion';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const obsidianStub: any = require('obsidian');

// "Città/Perché.md" in both Unicode forms (escaped so editors cannot normalize them).
const CITY_NFC = 'Citt\u00e0';
const CITY_NFD = 'Citta\u0300';
const WHY_NFC = 'Perch\u00e9.md';
const WHY_NFD = 'Perche\u0301.md';
const NOTE_NFC = `${CITY_NFC}/${WHY_NFC}`;
const NOTE_NFD = `${CITY_NFD}/${WHY_NFD}`;

const keys = (s3: FakeS3) => [...s3.objects.keys()].filter(k => !k.includes('.trash/')).sort();

test('helpers: canonical path, iCloud placeholder name, folder name mapping', () => {
  assert.notEqual(NOTE_NFC, NOTE_NFD);
  assert.equal(canonicalPath(NOTE_NFD), NOTE_NFC);
  assert.equal(canonicalPath(NOTE_NFC), NOTE_NFC);

  assert.equal(icloudPlaceholderPath('Note.md'), '.Note.md.icloud');
  assert.equal(icloudPlaceholderPath('a/b/Note.md'), 'a/b/.Note.md.icloud');

  const folders = new FolderNames();
  folders.addFile(`${CITY_NFD}/sub/x.md`);
  assert.equal(folders.resolveNewFile(`${CITY_NFC}/new.md`), `${CITY_NFD}/new.md`);
  assert.equal(folders.resolveNewFile(`${CITY_NFC}/sub/new.md`), `${CITY_NFD}/sub/new.md`);
  assert.equal(folders.resolveNewFile(`${CITY_NFC}/other/new.md`), `${CITY_NFD}/other/new.md`);
  assert.equal(folders.resolveNewFile('elsewhere/new.md'), 'elsewhere/new.md');
  assert.equal(folders.resolveNewFile('top.md'), 'top.md');
});

test('an iPhone that stores names as NFD and a PC that uses NFC share one key per note', async () => {
  const s3 = new FakeS3();
  const phone = new FakeVault(true, 'decompose'), pc = new FakeVault();
  phone.edit(NOTE_NFC, 'from the phone');
  assert.deepEqual(phone.notePaths(), [NOTE_NFD], 'the phone stores the decomposed name');
  const PHONE = await makeDevice(s3, phone), PC = await makeDevice(s3, pc);

  await sync(PHONE); tick();
  assert.deepEqual(keys(s3), [`vault/${NOTE_NFC}`], 'uploaded under the NFC key');
  await sync(PC); tick();
  assert.deepEqual(pc.notePaths(), [NOTE_NFC]);

  // Edits travel both ways and land on the existing file.
  pc.edit(NOTE_NFC, 'edited on the PC'); tick();
  await sync(PC); tick();
  const down = await sync(PHONE); tick();
  assert.equal(down.result.downloaded, 1);
  assert.deepEqual(phone.notePaths(), [NOTE_NFD], 'no second copy on the phone');
  assert.equal(phone.text(NOTE_NFD), 'edited on the PC');
  phone.edit(NOTE_NFD, 'edited on the phone'); tick();
  await sync(PHONE); tick();
  await sync(PC); tick();
  assert.equal(pc.text(NOTE_NFC), 'edited on the phone');
  assert.deepEqual(keys(s3), [`vault/${NOTE_NFC}`]);

  for (let round = 0; round < 2; round++) {
    assert.deepEqual(count((await sync(PHONE)).plan), NO_CHANGES, `phone round ${round}`); tick();
    assert.deepEqual(count((await sync(PC)).plan), NO_CHANGES, `pc round ${round}`); tick();
  }

  // A deletion on the phone reaches the PC.
  phone.remove(NOTE_NFD);
  const del = await sync(PHONE); tick();
  assert.equal(del.result.deleted, 1);
  assert.deepEqual(keys(s3), []);
  assert.equal(s3.text(`vault/.trash/${NOTE_NFC}`), 'edited on the phone');
  assert.equal((await sync(PC)).result.trashedLocally, 1);
  assert.deepEqual(pc.notePaths(), []);
});

test('a byte-exact file system holding an NFD name never gets a second NFC copy', async () => {
  // E.g. Android, after the note was copied over from a Mac.
  const s3 = new FakeS3();
  const pc = new FakeVault(), android = new FakeVault();
  pc.edit(NOTE_NFC, 'same text');
  const PC = await makeDevice(s3, pc);
  await sync(PC); tick();
  android.files.set(NOTE_NFD, { data: new TextEncoder().encode('same text'), mtime: clock.now });
  const ANDROID = await makeDevice(s3, android);

  // No history: same bytes, so the files are adopted as in sync.
  assert.deepEqual(count((await sync(ANDROID)).plan), NO_CHANGES);
  assert.deepEqual(android.notePaths(), [NOTE_NFD]);

  // A remote edit is written to the name that exists on disk.
  pc.edit(NOTE_NFC, 'edited on the PC'); tick();
  await sync(PC); tick();
  assert.equal((await sync(ANDROID)).result.downloaded, 1);
  assert.deepEqual(android.notePaths(), [NOTE_NFD]);
  assert.equal(android.text(NOTE_NFD), 'edited on the PC');

  // A new note in that folder joins the existing NFD folder, not a twin folder.
  pc.edit(`${CITY_NFC}/new.md`, 'new'); tick();
  await sync(PC); tick();
  await sync(ANDROID); tick();
  assert.deepEqual(android.notePaths(), [`${CITY_NFD}/new.md`, NOTE_NFD].sort());

  // A local edit goes to the existing NFC key.
  android.edit(NOTE_NFD, 'edited on android'); tick();
  await sync(ANDROID); tick();
  assert.deepEqual(keys(s3), [`vault/${CITY_NFC}/new.md`, `vault/${NOTE_NFC}`].sort());
  assert.equal(s3.text(`vault/${NOTE_NFC}`), 'edited on android');
});

test('a bucket key stored as NFD (older uploads) is updated and deleted in place', async () => {
  const s3 = new FakeS3();
  const pc = new FakeVault();
  s3.putForeign(`vault/${NOTE_NFD}`, 'old upload');
  tick();
  const PC = await makeDevice(s3, pc);
  await sync(PC); tick();
  assert.deepEqual(pc.notePaths(), [NOTE_NFC], 'downloaded under the canonical name');

  pc.edit(NOTE_NFC, 'edited'); tick();
  await sync(PC); tick();
  assert.deepEqual(keys(s3), [`vault/${NOTE_NFD}`], 'the existing key was overwritten, no twin key');
  assert.equal(s3.text(`vault/${NOTE_NFD}`), 'edited');
  assert.deepEqual(count((await sync(PC)).plan), NO_CHANGES); tick();

  pc.remove(NOTE_NFC);
  assert.equal((await sync(PC)).result.deleted, 1);
  assert.deepEqual(keys(s3), []);
});

test('the same name twice in different Unicode forms is left alone and reported', async () => {
  const s3 = new FakeS3();
  const linux = new FakeVault();
  linux.edit(`${CITY_NFC}.md`, 'composed');
  linux.edit(`${CITY_NFD}.md`, 'decomposed');
  linux.edit('plain.md', 'p');
  const A = await makeDevice(s3, linux);
  const { plan } = await sync(A); tick();
  assert.deepEqual(plan.duplicateNames, [`${CITY_NFC}.md`]);
  assert.ok(plan.unreadable.includes(`${CITY_NFC}.md`));
  assert.deepEqual(keys(s3), ['vault/plain.md'], 'neither copy uploaded');
  assert.equal(linux.notePaths().length, 3, 'both local copies kept');

  // Duplicates in the bucket: nothing is downloaded or deleted.
  const s3b = new FakeS3();
  s3b.putForeign(`vault/${CITY_NFC}.md`, 'one');
  s3b.putForeign(`vault/${CITY_NFD}.md`, 'two');
  const fresh = new FakeVault();
  const B = await makeDevice(s3b, fresh);
  const second = await sync(B);
  assert.deepEqual(second.plan.duplicateNames, [`${CITY_NFC}.md`]);
  assert.deepEqual(fresh.notePaths(), []);
  assert.equal(s3b.objects.size, 2);
  assert.equal((await B.syncAuto()).kind, 'nothing');
});

test('sync history saved under an NFD name still counts after the update', async () => {
  const s3 = new FakeS3();
  const pc = new FakeVault();
  pc.edit('keep.md', 'k');
  pc.edit(NOTE_NFC, 'x');
  const A = await makeDevice(s3, pc);
  await sync(A); tick();

  // Rewrite the saved state as an older version on a Mac would have keyed it.
  const statePath = '.obsidian/plugins/obsidian-qstorage-sync/sync-state.json';
  const state = JSON.parse(pc.text(statePath)!);
  state.files[NOTE_NFD] = { ...state.files[NOTE_NFC], path: NOTE_NFD };
  delete state.files[NOTE_NFC];
  pc.files.set(statePath, { data: new TextEncoder().encode(JSON.stringify(state)), mtime: clock.now });

  // The note was deleted while the old state was on disk. Without its history
  // the bucket copy would look new and be downloaded again.
  pc.remove(NOTE_NFC);
  const reloaded = await makeDevice(s3, pc);
  const { plan: afterReload, result: deletedResult } = await sync(reloaded); tick();
  assert.equal(afterReload.downloads.length, 0, 'not resurrected');
  assert.equal(deletedResult.deleted, 1, 'the deletion propagates');

  // Two entries collapsing into one name: both dropped, nothing deleted.
  pc.edit(NOTE_NFC, 'back'); tick();
  await sync(reloaded); tick();
  const st = JSON.parse(pc.text(statePath)!);
  st.files[NOTE_NFD] = { ...st.files[NOTE_NFC], path: NOTE_NFD, localMtime: 1 };
  pc.files.set(statePath, { data: new TextEncoder().encode(JSON.stringify(st)), mtime: clock.now });
  const clashed = await makeDevice(s3, pc);
  const plan = await clashed.analyze();
  assert.equal(plan.deletions.length + plan.localDeletions.length + plan.conflicts.length, 0);
  assert.deepEqual(count(plan), NO_CHANGES, 'identical copies are adopted again');
});

test('exclude patterns match a name in either Unicode form', () => {
  const engine = new ExclusionEngine({ userPatterns: [`${CITY_NFC}/**`] });
  assert.equal(engine.isExcluded(NOTE_NFD), true);
  assert.equal(engine.isExcluded(NOTE_NFC), true);
  const nfdPattern = new ExclusionEngine({ userPatterns: [`${CITY_NFD}/**`] });
  assert.equal(nfdPattern.isExcluded(NOTE_NFC), true);
  assert.equal(engine.isExcluded('other/x.md'), false);
});

test('iCloud: most files unreadable (not downloaded) deletes nothing and uploads nothing', async () => {
  const s3 = new FakeS3();
  const iphone = new FakeVault(true, 'insensitive');
  for (let i = 1; i <= 10; i++) iphone.edit(`n${i}.md`, `content ${i}`);
  const A = await makeDevice(s3, iphone);
  await sync(A); tick();

  for (let i = 1; i <= 8; i++) iphone.unstatable.add(`n${i}.md`);
  const { plan, result } = await sync(A); tick();
  assert.equal(plan.unreadable.length, 8);
  assert.deepEqual(count(plan), NO_CHANGES);
  assert.equal(plan.massDeletion, false);
  assert.equal(result.unreadable.length, 8);
  const auto = await A.syncAuto();
  assert.equal(auto.kind, 'nothing');
  for (let i = 1; i <= 10; i++) assert.equal(s3.text(`vault/n${i}.md`), `content ${i}`);
});

test('iCloud: a note evicted to a .icloud placeholder is not deleted from the bucket', async () => {
  const s3 = new FakeS3();
  const iphone = new FakeVault(true, 'insensitive');
  iphone.edit('folder/Note.md', 'text');
  iphone.edit('other.md', 'o');
  const A = await makeDevice(s3, iphone);
  await sync(A); tick();

  // iOS replaces the file with a hidden placeholder, which Obsidian does not list.
  const f = iphone.files.get('folder/Note.md')!;
  iphone.files.delete('folder/Note.md');
  iphone.files.set('folder/.Note.md.icloud', f);
  const { plan, result } = await sync(A); tick();
  assert.equal(plan.deletions.length, 0);
  assert.deepEqual(plan.unreadable, ['folder/Note.md']);
  assert.equal(result.deleted, 0);
  assert.equal(s3.text('vault/folder/Note.md'), 'text');
});

test('iCloud: a file whose content is not downloaded is never uploaded empty', async () => {
  const s3 = new FakeS3();
  const iphone = new FakeVault(true, 'insensitive');
  iphone.edit('a.md', 'full text');
  const A = await makeDevice(s3, iphone);
  await sync(A); tick();

  iphone.edit('a.md', 'newer full text'); tick();
  iphone.evicted.add('a.md');
  const first = await sync(A); tick();
  assert.equal(first.result.uploaded, 0);
  assert.equal(first.result.skipped.length, 1);
  assert.match(first.result.skipped[0].reason, /read 0 of 15 bytes/);
  assert.equal(s3.text('vault/a.md'), 'full text', 'bucket copy untouched');

  iphone.evicted.delete('a.md');
  assert.equal((await sync(A)).result.uploaded, 1, 'uploads once readable');
  assert.equal(s3.text('vault/a.md'), 'newer full text');
});

test('iCloud: a note not downloaded on a device without history is not downloaded next to its placeholder', async () => {
  const s3 = new FakeS3();
  s3.putForeign('vault/folder/Note.md', 'in the bucket');
  tick();
  const iphone = new FakeVault(true, 'insensitive');
  iphone.edit('folder/.Note.md.icloud', 'placeholder');
  iphone.edit('other.md', 'o');
  const A = await makeDevice(s3, iphone);
  const { plan } = await sync(A);
  assert.equal(plan.downloads.length, 0);
  assert.deepEqual(plan.unreadable, ['folder/Note.md']);
  assert.equal(iphone.text('folder/Note.md'), undefined, 'no second file next to the placeholder');
});

test('iCloud: auto-sync retries a skipped file once, not every few seconds', async () => {
  const s3 = new FakeS3();
  const iphone = new FakeVault(true, 'insensitive');
  iphone.edit('a.md', 'full text');
  const A = await makeDevice(s3, iphone);
  await sync(A); tick();
  iphone.edit('a.md', 'newer full text'); tick();
  iphone.evicted.add('a.md');

  const plugin: any = { app: { vault: { on: () => ({}), offref: () => {} } } };
  const manager = new AutoSyncManager(plugin, () => A, null, () => {});
  const m = manager as any;
  m.enabled = true;
  try {
    await m.executeAutoSync();
    assert.notEqual(m.debounceTimer, null, 'one quick follow-up for the skipped file');
    m.clearTimers();
    await m.executeAutoSync();
    assert.equal(m.debounceTimer, null, 'still skipped: wait for the next poll or file event');
    assert.equal(s3.text('vault/a.md'), 'full text');

    iphone.evicted.delete('a.md');
    await m.executeAutoSync();
    assert.equal(s3.text('vault/a.md'), 'newer full text');
  } finally {
    manager.destroy();
  }
});

test('a conflict on a note stored as NFD is resolved in place (keep both)', async () => {
  const s3 = new FakeS3();
  const pc = new FakeVault(), android = new FakeVault();
  pc.edit(NOTE_NFC, 'v1');
  const PC = await makeDevice(s3, pc);
  await sync(PC); tick();
  android.files.set(NOTE_NFD, { data: new TextEncoder().encode('v1'), mtime: clock.now });
  const ANDROID = await makeDevice(s3, android);
  await sync(ANDROID); tick();

  pc.edit(NOTE_NFC, 'PC version'); tick();
  await sync(PC); tick();
  android.edit(NOTE_NFD, 'Android version'); tick();
  const plan = await ANDROID.analyze();
  assert.equal(plan.conflicts.length, 1);
  const c = plan.conflicts[0];
  const { conflictResult } = await ANDROID.executePreviewed(plan, [
    { path: c.path, choice: 'keep_both', localMtime: c.localMtime!, remoteMtime: c.remoteMtime! },
  ]);
  assert.deepEqual(conflictResult?.errors, []);
  assert.equal(conflictResult?.conflictCopies, 1);
  tick();
  const paths = android.notePaths();
  assert.equal(paths.length, 2);
  assert.ok(paths.includes(NOTE_NFD), 'original kept under its on-disk name');
  assert.equal(android.text(NOTE_NFD), 'Android version');
  const copy = paths.find(p => p !== NOTE_NFD)!;
  assert.ok(copy.startsWith(`${CITY_NFD}/`), 'conflict copy next to the original');
  assert.equal(android.text(copy), 'PC version');
  assert.equal(s3.text(`vault/${NOTE_NFC}`), 'Android version');
  assert.equal(keys(s3).length, 2);
  assert.ok(keys(s3).every(k => k === k.normalize('NFC')), 'bucket keys are NFC');
  await sync(PC); tick();
  assert.equal(pc.notePaths().length, 2);
  assert.deepEqual(count((await sync(ANDROID)).plan), NO_CHANGES);
  assert.deepEqual(count((await sync(PC)).plan), NO_CHANGES);
});

// ---------------------------------------------------------------------------
// App suspension: requests through the real SDK and the requestUrl handler,
// against a small HTTP model of S3 that can stop answering.

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function httpS3(store: Map<string, { body: Uint8Array; mtime: string; lastModified: Date }>, state: { suspended: boolean }) {
  const ok = (body: Uint8Array | string = '', headers: Record<string, string> = {}) => ({
    status: 200, headers, arrayBuffer: (typeof body === 'string' ? new TextEncoder().encode(body) : body).slice().buffer,
  });
  return async (p: any) => {
    if (state.suspended) return new Promise(() => {}); // the app is in the background: no answer
    const url = new URL(p.url);
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    if (p.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const items = [...store.entries()].filter(([k]) => k.startsWith(prefix));
      const contents = items.map(([k, o]) =>
        `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><Size>${o.body.byteLength}</Size></Contents>`).join('');
      return ok(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
        { 'content-type': 'application/xml' });
    }
    const o = store.get(key);
    if (p.method === 'HEAD' || p.method === 'GET') {
      if (!o) return { status: 404, headers: {}, arrayBuffer: new ArrayBuffer(0) };
      return ok(p.method === 'GET' ? o.body : '', {
        'content-length': String(o.body.byteLength), 'last-modified': o.lastModified.toUTCString(), 'x-amz-meta-mtime': o.mtime, etag: '"e"',
      });
    }
    if (p.method === 'PUT') {
      store.set(key, { body: new Uint8Array(p.body), mtime: p.headers['x-amz-meta-mtime'], lastModified: new Date(clock.now) });
      return ok('', { etag: '"e"' });
    }
    throw new Error(`unexpected ${p.method} ${p.url}`);
  };
}

test('a request cut off by app suspension times out, and the next sync after resume completes', { timeout: 10_000 }, async () => {
  const store = new Map<string, { body: Uint8Array; mtime: string; lastModified: Date }>();
  const state = { suspended: false };
  const savedDelay = retryDefaults.baseDelay;
  retryDefaults.baseDelay = 1;
  obsidianStub.transport = httpS3(store, state);
  try {
    const client = new S3Client({
      endpoint: 'https://qstorage.example', region: 'q-world-1', forcePathStyle: true,
      credentials: { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' },
      requestHandler: new ObsidianHttpHandler(() => 40) as any,
      maxAttempts: 1,
    });
    const phone = new FakeVault(false, 'insensitive');
    phone.edit('n.md', 'typed on the phone');
    const PHONE = await makeDevice(client as any, phone, { bucket: 'b' });

    // Every PUT hangs: the upload fails with a timeout instead of blocking the queue forever.
    const realTransport = obsidianStub.transport;
    obsidianStub.transport = async (p: any) => (p.method === 'PUT' ? new Promise(() => {}) : realTransport(p));
    const started = Date.now();
    const first = await PHONE.syncAuto();
    assert.ok(Date.now() - started < 5_000, 'gave up quickly');
    assert.equal(first.kind, 'synced');
    if (first.kind === 'synced') {
      assert.equal(first.result.uploaded, 0);
      assert.equal(first.result.errors.length, 1);
      assert.match(first.result.errors[0].error, /Network error \(no response/);
    }
    assert.equal(PHONE.isBusy(), false, 'the sync queue is free again');

    // Fully suspended, then resumed: the queue still works and the note uploads.
    obsidianStub.transport = realTransport;
    state.suspended = true;
    await assert.rejects(PHONE.syncAuto());
    state.suspended = false;
    const second = await PHONE.syncAuto();
    assert.equal(second.kind, 'synced');
    if (second.kind === 'synced') assert.equal(second.result.uploaded, 1);
    assert.equal(new TextDecoder().decode(store.get('vault/n.md')!.body), 'typed on the phone');
    tick();
    assert.equal((await PHONE.syncAuto()).kind, 'nothing', 'and nothing is left to do');
  } finally {
    obsidianStub.transport = null;
    retryDefaults.baseDelay = savedDelay;
  }
});

test('auto-sync schedules a sync when the app returns to the foreground or the network comes back', async () => {
  const g = globalThis as any;
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  const win = new EventTarget();
  g.document = doc;
  g.window = win;
  let cleanup = () => {};
  try {
    const plugin: any = { app: { vault: { on: () => ({}), offref: () => {} } } };
    const manager = new AutoSyncManager(plugin, () => null, null, () => {});
    manager.enable();
    cleanup = () => manager.destroy();
    const m = manager as any;
    const pending = () => m.debounceTimer !== null;
    m.clearTimers(); // enable() schedules a catch-up sync; start from a clean slate

    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(pending(), false, 'going to the background does not sync');
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(pending(), true, 'back in the foreground: sync scheduled');
    m.clearTimers();

    win.dispatchEvent(new Event('online'));
    assert.equal(pending(), true, 'network back: sync scheduled');
    m.clearTimers();

    manager.pause();
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(pending(), false, 'a paused auto-sync stays paused');
    manager.resume();

    manager.disable();
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('online'));
    assert.equal(pending(), false, 'listeners removed on disable');
    manager.destroy();
  } finally {
    cleanup(); // stops the poll timer even when an assertion failed
    delete g.document;
    delete g.window;
  }
});

test('auto-sync never stays on "Syncing" after a failed sync', async () => {
  const statuses: string[] = [];
  const statusBar: any = { setStatus: (s: string) => statuses.push(s), getStatus: () => statuses[statuses.length - 1], formatLastSyncTime: () => 'at 0:00' };
  const failing: any = { syncAuto: async () => { throw Object.assign(new Error('Network error: no response after 60s'), { name: 'NetworkError' }); } };
  const plugin: any = { app: { vault: { on: () => ({}), offref: () => {} } } };
  const outcomes: string[] = [];
  const manager = new AutoSyncManager(plugin, () => failing, statusBar, () => {}, s => outcomes.push(s));
  (manager as any).enabled = true;
  await (manager as any).executeAutoSync();
  assert.deepEqual(statuses, ['syncing', 'error']);
  assert.equal((manager as any).isSyncing, false);
  assert.match(outcomes[0], /failed: Network error/);
  manager.destroy();
});

// ---------------------------------------------------------------------------

test('bundle only uses syntax and APIs that iOS 14 WebKit has (run npm run build first)', () => {
  const fs = require('fs');
  const { createRequire } = require('module');
  const esbuild = createRequire(`${process.cwd()}/package.json`)('esbuild');
  const bundle: string = fs.readFileSync('dist/main.js', 'utf8');

  // esbuild rewrites any syntax Safari 14 lacks (including regex features such
  // as lookbehind, which fails to even parse before iOS 16.4). Same output with
  // and without the Safari 14 target means there is none.
  const modern = esbuild.transformSync(bundle, { target: 'esnext', minifyWhitespace: true }).code;
  const safari14 = esbuild.transformSync(bundle, { target: 'safari14', minifyWhitespace: true }).code;
  assert.ok(modern === safari14, 'the bundle contains syntax newer than Safari 14');

  // Regex features hidden in strings, and runtime APIs newer than Safari 14,
  // unless the code checks for them first.
  const banned: Array<[RegExp, string]> = [
    [/\(\?<[=!]/, 'regex lookbehind (Safari 16.4)'],
    [/structuredClone\(/, 'structuredClone (Safari 15.4)'],
    [/Object\.hasOwn\(/, 'Object.hasOwn (Safari 15.4)'],
    [/\.findLast(Index)?\(/, 'Array findLast (Safari 15.4)'],
    [/\.at\(-?\d+\)/, 'Array/String .at() (Safari 15.4)'],
    [/AbortSignal\.(timeout|any)\(/, 'AbortSignal.timeout/any (Safari 16/17.4)'],
    [/\.to(Sorted|Reversed|Spliced)\(/, 'change-array-by-copy (Safari 16)'],
    [/Promise\.withResolvers|Object\.groupBy|Map\.groupBy|Array\.fromAsync/, 'ES2024 APIs (Safari 17+)'],
    [/ReadableStream\.from\(|\.isWellFormed\(/, 'very new APIs'],
  ];
  for (const [pattern, what] of banned) {
    assert.equal(pattern.test(bundle), false, `bundle uses ${what}`);
  }
  // crypto.randomUUID (Safari 15.4) is allowed only behind a feature check.
  const uuidUses = bundle.match(/crypto\.randomUUID/g)?.length ?? 0;
  const guarded = bundle.match(/crypto\.randomUUID&&crypto\.randomUUID\.bind/g)?.length ?? 0;
  assert.equal(uuidUses, guarded * 2, 'crypto.randomUUID used without a feature check');
});
