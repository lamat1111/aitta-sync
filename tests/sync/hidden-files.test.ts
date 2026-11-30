import './setup-dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHiddenFolders } from '../../src/exclusion';
import { FakeS3, FakeVault, NO_CHANGES, count, makeDevice, sync } from './fakes';

// Obsidian never indexes names starting with a dot. Aitta lists the config
// folder and the extra hidden folders from disk and leaves every other hidden
// file on its own device (observed on Android 2026-11-30: 1,412 hidden files
// stuck under "Could not be checked" after a first sync).

test('hidden plugin caches stay on their device, and the next preview is clean', async () => {
  const s3 = new FakeS3();
  const desktop = new FakeVault();
  const android = new FakeVault();
  desktop.edit('note.md', 'note');
  desktop.edit('.smart-env/multi/note_md.ajson', 'embeddings');
  desktop.edit('.obsidian/app.json', '{"theme":"dark"}');
  // What an older Aitta, or another tool, left in the bucket.
  s3.putForeign('vault/.temp/scratch.txt', 'scratch');

  const first = await sync(await makeDevice(s3, desktop));
  assert.deepEqual(first.plan.uploads.map(a => a.path).sort(), ['.obsidian/app.json', 'note.md']);
  assert.equal(s3.text('vault/.smart-env/multi/note_md.ajson'), undefined);

  const androidEngine = await makeDevice(s3, android);
  const { plan } = await sync(androidEngine);
  assert.deepEqual(plan.downloads.map(a => a.path).sort(), ['.obsidian/app.json', 'note.md']);
  assert.deepEqual(plan.unreadable, []);
  assert.equal(android.text('.temp/scratch.txt'), undefined);

  const again = await androidEngine.analyze();
  assert.deepEqual(count(again), NO_CHANGES);
  assert.deepEqual(again.unreadable, []);
  assert.deepEqual(again.unchanged.map(a => a.path).sort(), ['.obsidian/app.json', 'note.md']);
});

test('hidden files tracked before the fix are paused, not deleted, and compared afresh if re-included', async () => {
  const s3 = new FakeS3();
  const android = new FakeVault();
  const cache = '.smart-env/multi/note_md.ajson';
  s3.putForeign(`vault/${cache}`, 'desktop embeddings');
  // The phone's state after its first sync: the hidden file is tracked.
  await sync(await makeDevice(s3, android, { extraHiddenFolders: '.smart-env' }));
  assert.equal(android.text(cache), 'desktop embeddings');

  const engine = await makeDevice(s3, android);
  const { plan, result } = await sync(engine);
  assert.deepEqual(count(plan), NO_CHANGES);
  assert.deepEqual(plan.unreadable, []);
  assert.equal(plan.trackedFileCount, 0);
  assert.equal(result.deleted + result.trashedLocally, 0);
  assert.equal(engine.metadataManager.getFileMetadata(cache)?.configSyncPaused, true);
  assert.equal(android.text(cache), 'desktop embeddings');
  assert.equal(s3.text(`vault/${cache}`), 'desktop embeddings');

  // Both copies change while the folder is out of scope.
  android.edit(cache, 'phone embeddings');
  s3.putForeign(`vault/${cache}`, 'newer desktop embeddings');
  const reincluded = await (await makeDevice(s3, android, { extraHiddenFolders: '.smart-env/' })).analyze();
  assert.deepEqual(reincluded.conflicts.map(a => a.path), [cache]);
  assert.deepEqual(reincluded.uploads, []);
  assert.deepEqual(reincluded.downloads, []);
});

test('an extra hidden folder syncs both ways', async () => {
  const s3 = new FakeS3();
  const desktop = new FakeVault();
  const android = new FakeVault();
  const data = '.my-plugin/data/items.json';
  desktop.edit(data, 'v1');
  desktop.edit('.my-plugin-other/skip.json', 'not listed');
  const desktopEngine = await makeDevice(s3, desktop, { extraHiddenFolders: '.my-plugin\n../escape\nnot-hidden' });
  const androidEngine = await makeDevice(s3, android, { extraHiddenFolders: '.my-plugin' });
  await sync(desktopEngine);
  assert.equal(s3.text(`vault/${data}`), 'v1');
  assert.equal(s3.text('vault/.my-plugin-other/skip.json'), undefined);

  await sync(androidEngine);
  assert.equal(android.text(data), 'v1');
  android.edit(data, 'v2');
  const { result } = await sync(androidEngine);
  assert.equal(result.uploaded, 1);
  await sync(desktopEngine);
  assert.equal(desktop.text(data), 'v2');
});

test('Obsidian settings sync both ways, including a deletion', async () => {
  const s3 = new FakeS3();
  const desktop = new FakeVault();
  const android = new FakeVault();
  android.hasSystemTrash = false;
  android.trashOption = 'system';
  const app = '.obsidian/app.json';
  const snippet = '.obsidian/snippets/wide.css';
  desktop.edit(app, 'desktop');
  desktop.edit(snippet, 'body{}');
  const desktopEngine = await makeDevice(s3, desktop);
  const androidEngine = await makeDevice(s3, android);
  await sync(desktopEngine);
  await sync(androidEngine);
  assert.equal(android.text(app), 'desktop');

  android.edit(app, 'phone');
  const fromPhone = await sync(androidEngine);
  assert.equal(fromPhone.result.uploaded, 1);
  await sync(desktopEngine);
  assert.equal(desktop.text(app), 'phone');

  desktop.remove(snippet);
  const removal = await sync(desktopEngine);
  assert.deepEqual(removal.plan.deletions.map(a => a.path), [snippet]);
  const { plan, result } = await sync(androidEngine);
  assert.deepEqual(plan.localDeletions.map(a => a.path), [snippet]);
  assert.equal(result.trashedLocally, 1);
  assert.deepEqual(result.skipped, []);
  // No system trash on mobile: Obsidian's fallback is the vault's .trash folder.
  assert.equal(android.text(snippet), undefined);
  assert.equal(android.text(`.trash/${snippet}`), 'body{}');
});

test('a config folder that cannot be listed leaves its files alone and says why', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('.obsidian/app.json', 'settings');
  vault.edit('note.md', 'note');
  const engine = await makeDevice(s3, vault);
  await sync(engine);

  vault.unlistable.add('.obsidian');
  const { plan, result } = await sync(engine);
  assert.deepEqual(plan.unreadable, ['.obsidian/app.json']);
  assert.match(plan.unreadableReasons['.obsidian/app.json'], /could not list the folder \.obsidian/);
  assert.deepEqual(count(plan), NO_CHANGES);
  assert.equal(result.unreadableReasons?.['.obsidian/app.json'], plan.unreadableReasons['.obsidian/app.json']);
  assert.equal(s3.text('vault/.obsidian/app.json'), 'settings');
});

test('a file Obsidian has not indexed yet says so', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('note.md', 'note');
  const engine = await makeDevice(s3, vault);
  await sync(engine);
  const getFiles = vault.getFiles.bind(vault);
  vault.getFiles = () => getFiles().filter(file => file.path !== 'note.md');
  const plan = await engine.analyze();
  assert.deepEqual(plan.unreadable, ['note.md']);
  assert.match(plan.unreadableReasons['note.md'], /Obsidian has not listed it yet/);
});

test('the hidden folders setting keeps only hidden folders inside the vault', () => {
  assert.deepEqual(
    parseHiddenFolders('.my-plugin\n /.space/ \n\nnot-hidden\nnotes/.attachments\n../escape\n.a/../b\n./x\n.my-plugin\n.café'),
    ['.my-plugin', '.space', 'notes/.attachments', '.café'],
  );
});

test('iCloud placeholders and .DS_Store inside the config folder are never synced', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('.obsidian/app.json', 'settings');
  vault.edit('.obsidian/plugins/x/.main.js.icloud', 'placeholder');
  vault.edit('.obsidian/.DS_Store', 'finder');
  const { plan } = await sync(await makeDevice(s3, vault));
  assert.deepEqual(plan.uploads.map(a => a.path), ['.obsidian/app.json']);
  assert.deepEqual(plan.unreadable, []);
});

test('a synced hidden folder missing from this device is left alone, not deleted', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  vault.edit('.space/folders.json', 'folder data');
  const engine = await makeDevice(s3, vault, { extraHiddenFolders: '.space' });
  await sync(engine);
  vault.remove('.space/folders.json');
  s3.putForeign('vault/.space/new.json', 'from another device');

  const { plan, result } = await sync(engine);
  assert.deepEqual(plan.deletions, []);
  assert.deepEqual(plan.unreadable, ['.space/folders.json']);
  assert.match(plan.unreadableReasons['.space/folders.json'], /not on this device/);
  // Files with no history on this device still arrive.
  assert.deepEqual(plan.downloads.map(a => a.path), ['.space/new.json']);
  assert.equal(result.deleted, 0);
  assert.equal(s3.text('vault/.space/folders.json'), 'folder data');
});

test('a hidden folder spelled in NFD on disk is found from the NFC setting', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const nfd = '.café'.normalize('NFD');
  vault.edit(`${nfd}/data.json`, 'data');
  const engine = await makeDevice(s3, vault, { extraHiddenFolders: '.café' });
  const first = await sync(engine);
  assert.deepEqual(first.plan.uploads.map(a => a.path), ['.café/data.json']);
  vault.edit(`${nfd}/data.json`, 'edited');
  const second = await sync(engine);
  assert.deepEqual(second.plan.deletions, []);
  assert.deepEqual(second.plan.uploads.map(a => a.path), ['.café/data.json']);
});

test('re-including a paused hidden folder adopts identical copies', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault();
  const path = '.space/folders.json';
  vault.edit(path, 'same');
  await sync(await makeDevice(s3, vault, { extraHiddenFolders: '.space' }));
  await makeDevice(s3, vault);
  const engine = await makeDevice(s3, vault, { extraHiddenFolders: '.space' });
  const { plan } = await sync(engine);
  assert.deepEqual(count(plan), NO_CHANGES);
  assert.equal(engine.metadataManager.getFileMetadata(path)?.configSyncPaused, undefined);
});

for (const option of ['none', 'local', 'system'] as const) {
  test(`a hidden config file deleted elsewhere follows the Deleted files setting (${option})`, async () => {
    const s3 = new FakeS3();
    const desktop = new FakeVault();
    const phone = new FakeVault();
    phone.trashOption = option;
    const path = '.obsidian/snippets/wide.css';
    desktop.edit(path, 'body{}');
    const desktopEngine = await makeDevice(s3, desktop);
    const phoneEngine = await makeDevice(s3, phone);
    await sync(desktopEngine);
    await sync(phoneEngine);
    desktop.remove(path);
    await sync(desktopEngine);
    const { result } = await sync(phoneEngine);
    assert.equal(result.trashedLocally, 1);
    assert.equal(phone.text(path), undefined);
    assert.equal(phone.text(`.trash/${path}`), option === 'local' ? 'body{}' : undefined);
    assert.equal(phone.systemTrash.has(path), option === 'system');
  });
}

test('a hidden deletion is skipped if the Deleted files setting changed after the preview', async () => {
  const s3 = new FakeS3();
  const desktop = new FakeVault();
  const phone = new FakeVault();
  const path = '.obsidian/snippets/wide.css';
  desktop.edit(path, 'body{}');
  const desktopEngine = await makeDevice(s3, desktop);
  const phoneEngine = await makeDevice(s3, phone);
  await sync(desktopEngine);
  await sync(phoneEngine);
  desktop.remove(path);
  await sync(desktopEngine);
  const preview = await phoneEngine.analyze();
  phone.trashOption = 'none';
  const { result } = await phoneEngine.executePreviewed(preview, null, undefined, {
    remoteTrashRetention: '30-days',
    localTrashOption: 'local',
  });
  assert.equal(result.trashedLocally, 0);
  assert.match(result.skipped[0]?.reason ?? '', /Deleted files setting changed/);
  assert.equal(phone.text(path), 'body{}');
});

test('an iCloud-evicted config file is left alone, not deleted from QStorage', async () => {
  const s3 = new FakeS3();
  const vault = new FakeVault(true, 'insensitive');
  const path = '.obsidian/app.json';
  vault.edit(path, 'settings');
  const engine = await makeDevice(s3, vault);
  await sync(engine);
  // iOS evicts the file and leaves a hidden placeholder next to it.
  vault.remove(path);
  vault.edit('.obsidian/.app.json.icloud', 'placeholder');
  const { plan, result } = await sync(engine);
  assert.deepEqual(plan.deletions, []);
  assert.deepEqual(plan.unreadable, [path]);
  assert.equal(result.deleted, 0);
  assert.equal(s3.text(`vault/${path}`), 'settings');
});

test('a new mobile install starts without syncing plugins; saved settings are never changed', async () => {
  const { initialSettings } = await import('../../src/settings');
  assert.equal(initialSettings(null, true).syncCommunityPlugins, false);
  assert.equal(initialSettings({}, true).syncCommunityPlugins, false);
  assert.equal(initialSettings(null, false).syncCommunityPlugins, true);
  assert.equal(initialSettings({ bucketName: 'b' }, true).syncCommunityPlugins, true);
  assert.equal(initialSettings({ syncCommunityPlugins: true }, true).syncCommunityPlugins, true);
  assert.equal(initialSettings(null, true).syncObsidianConfig, true);
});
