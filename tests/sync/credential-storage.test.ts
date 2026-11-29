import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { App } from 'obsidian';
import { CredentialStorage } from '../../src/credential-storage';
import { DEFAULT_SETTINGS } from '../../src/settings';
import AittaPlugin from '../../src/main';

const legacy = { accessKeyId: 'fixture-id', secretAccessKey: 'fixture-secret' };
const replacement = { accessKeyId: 'replacement-id', secretAccessKey: 'replacement-secret' };

class FakeSecrets implements Pick<App['secretStorage'], 'getSecret' | 'setSecret'> {
  private memory = new Map<string, string>();
  private disk = new Map<string, string>();
  fail = false;
  dropWrites = false;

  getSecret(id: string): string | null {
    return this.memory.get(id) ?? null;
  }

  setSecret(id: string, value: string): void {
    assert.match(id, /^[a-z0-9-]{1,64}$/);
    if (this.fail) throw new Error('write failed');
    this.memory.set(id, value);
    if (!this.dropWrites) this.disk.set(id, value);
  }

  restart(): void {
    this.memory = new Map(this.disk);
  }
}

function vault(secretStorage = new FakeSecrets()) {
  let namespace: unknown = null;
  return {
    app: {
      secretStorage: secretStorage as App['secretStorage'],
      loadLocalStorage: () => namespace,
      saveLocalStorage: (_key: string, value: unknown) => { namespace = value; },
    },
    secretStorage,
  };
}

const keys = ({ accessKeyId, secretAccessKey }: Partial<typeof DEFAULT_SETTINGS>) =>
  ({ accessKeyId, secretAccessKey });
const noKeys = { accessKeyId: undefined, secretAccessKey: undefined };

test('plugin settings saves retain only the legacy keys across plugin reload', async () => {
  const { app } = vault();
  let data: object = { ...legacy };
  const makePlugin = () => Object.assign(Object.create(AittaPlugin.prototype) as AittaPlugin, {
    app,
    saveChain: Promise.resolve(),
    loadData: async () => data,
    saveData: async (next: object) => { data = next; },
  });

  const initial = makePlugin();
  await initial.loadSettings();
  initial.saveCredentials(replacement.accessKeyId, replacement.secretAccessKey);
  initial.settings.bucketName = 'test-bucket';
  await initial.saveSettings();
  assert.deepEqual(keys(data), legacy);

  const reload = makePlugin();
  await reload.loadSettings();
  assert.deepEqual(keys(reload.settings), replacement);
  assert.deepEqual(keys(data), legacy);
  assert.equal(reload.settings.bucketName, 'test-bucket');
});

test('only a fresh Obsidian session returning the same keys removes plaintext', async () => {
  const { app, secretStorage } = vault();
  const session = {};
  let data: Partial<typeof DEFAULT_SETTINGS> = { ...legacy, bucketName: 'test-bucket' };
  const save = async (next: typeof data) => { data = next; };

  for (let attempt = 0; attempt < 2; attempt++) {
    const settings = { ...DEFAULT_SETTINGS, ...data };
    const storage = new CredentialStorage(app, session);
    await storage.load(settings, save);
    await save(storage.settingsData(settings));
    assert.deepEqual(keys(data), legacy);
  }

  secretStorage.restart();
  const settings = { ...DEFAULT_SETTINGS, ...data };
  const storage = new CredentialStorage(app, {});
  await storage.load(settings, save);
  assert.equal(storage.migrationPending, false);
  assert.deepEqual(keys(data), noKeys);
  assert.deepEqual(keys(settings), legacy);
  assert.equal(data.bucketName, 'test-bucket');
});

test('failed writes, dropped writes and failed cleanup retain the original keys', async () => {
  const { app, secretStorage } = vault();
  const settings = { ...DEFAULT_SETTINGS, ...legacy };
  let unexpectedSaves = 0;
  const unexpectedSave = async () => { unexpectedSaves++; };
  secretStorage.fail = true;
  let storage = new CredentialStorage(app, {});
  await storage.load(settings, unexpectedSave);
  assert.throws(() => storage.change(settings, replacement));
  assert.deepEqual(keys(settings), legacy);
  assert.deepEqual(keys(storage.settingsData(settings)), legacy);

  secretStorage.fail = false;
  secretStorage.dropWrites = true;
  await new CredentialStorage(app, {}).load(settings, unexpectedSave);
  secretStorage.restart();
  assert.equal(unexpectedSaves, 0);
  secretStorage.dropWrites = false;
  await new CredentialStorage(app, {}).load(settings, unexpectedSave);
  secretStorage.restart();

  storage = new CredentialStorage(app, {});
  let attempted = false;
  await storage.load(settings, async next => {
    attempted = true;
    assert.deepEqual(keys(next), noKeys);
    throw new Error('settings write failed');
  });
  assert.equal(attempted, true);
  assert.deepEqual(keys(storage.settingsData(settings)), legacy);
});

test('new keys are omitted from plugin settings even when Obsidian loses its write', async () => {
  const { app, secretStorage } = vault();
  const settings = { ...DEFAULT_SETTINGS };
  const storage = new CredentialStorage(app, {});
  secretStorage.dropWrites = true;
  storage.change(settings, replacement);
  const data = storage.settingsData(settings);
  assert.deepEqual(keys(data), noKeys);
  assert.deepEqual(keys(settings), replacement);

  secretStorage.restart();
  const restored = { ...DEFAULT_SETTINGS, ...data };
  const restarted = new CredentialStorage(app, {});
  await restarted.load(restored, async () => {});
  assert.deepEqual(keys(restored), keys(DEFAULT_SETTINGS));
  assert.equal(restarted.readFailed, true);
});

test('saving replacement keys during migration preserves the original until restart', async () => {
  const { app, secretStorage } = vault();
  const settings = { ...DEFAULT_SETTINGS, ...legacy };
  const session = {};
  let storage = new CredentialStorage(app, session);
  await storage.load(settings, async () => {});
  storage.change(settings, replacement);
  const data = storage.settingsData(settings);
  assert.deepEqual(keys(data), legacy);

  const reloaded = { ...DEFAULT_SETTINGS, ...data };
  storage = new CredentialStorage(app, session);
  await storage.load(reloaded, async () => {});
  assert.equal(storage.migrationPending, true);
  assert.deepEqual(keys(reloaded), replacement);

  secretStorage.restart();
  storage = new CredentialStorage(app, {});
  const restarted = { ...DEFAULT_SETTINGS, ...data };
  await storage.load(restarted, async next => { assert.deepEqual(keys(next), noKeys); });
  assert.equal(storage.migrationPending, false);
  assert.deepEqual(keys(restarted), replacement);
});

test('copied settings do not select the source secret in a shared store', async () => {
  const source = vault();
  const settings = { ...DEFAULT_SETTINGS, bucketName: 'test-bucket' };
  const original = new CredentialStorage(source.app, {});
  original.change(settings, legacy);
  const data = original.settingsData(settings);
  assert.deepEqual(keys(data), noKeys);

  const copy = vault(source.secretStorage);
  const copiedSettings = { ...DEFAULT_SETTINGS, ...data };
  const copied = new CredentialStorage(copy.app, {});
  await copied.load(copiedSettings, async () => {});
  assert.deepEqual(keys(copiedSettings), keys(DEFAULT_SETTINGS));
  copied.change(copiedSettings, replacement);

  source.secretStorage.restart();
  for (const [app, expected] of [[source.app, legacy], [copy.app, replacement]] as const) {
    const restored = { ...DEFAULT_SETTINGS, ...data };
    await new CredentialStorage(app, {}).load(restored, async () => {});
    assert.deepEqual(keys(restored), expected);
  }
});
