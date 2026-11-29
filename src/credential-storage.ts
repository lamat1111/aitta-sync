import type { App } from 'obsidian';
import type { AittaSettings } from './settings';
import { logger } from './logger';

type Credentials = Pick<AittaSettings, 'accessKeyId' | 'secretAccessKey'>;
type StoredCredentials = Credentials & { migrationBackup?: Credentials };
type VaultStorage = Pick<App, 'secretStorage' | 'loadLocalStorage' | 'saveLocalStorage'>;

const NAMESPACE_KEY = 'aitta-sync-credential-namespace';
const WRITE_MARKER = Symbol.for('aitta-sync.secret-writes');
type RendererSession = { [WRITE_MARKER]?: Set<string> };

function matches(a: Credentials | undefined, b: Credentials): boolean {
  return a !== undefined && a.accessKeyId === b.accessKeyId && a.secretAccessKey === b.secretAccessKey;
}

function isCredentials(value: unknown): value is Credentials {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Credentials>;
  return typeof candidate.accessKeyId === 'string' && typeof candidate.secretAccessKey === 'string';
}

export class CredentialStorage {
  private legacy?: Credentials;
  private readonly writes: Set<string>;
  readFailed = false;

  constructor(
    private readonly app: VaultStorage,
    session: RendererSession = globalThis as typeof globalThis & RendererSession,
  ) {
    // Plugin reloads share this renderer and may reuse SecretStorage's in-memory cache.
    this.writes = session[WRITE_MARKER] ??= new Set();
  }

  get migrationPending(): boolean {
    return this.legacy !== undefined;
  }

  async load(settings: AittaSettings, save: (data: object) => Promise<void>): Promise<void> {
    const legacy = { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey };
    if (legacy.accessKeyId || legacy.secretAccessKey) this.legacy = legacy;

    try {
      const id = this.secretId(this.migrationPending);
      if (!id) return;
      const stored = this.read(id);
      if (!stored) {
        if (this.legacy) this.write(id, this.legacy);
        else this.readFailed = true;
        return;
      }

      if (this.legacy && !matches(stored, legacy) && !matches(stored.migrationBackup, legacy)) {
        logger.warn('Stored QStorage credentials differ from the legacy settings. Keeping the legacy copy.');
        return;
      }

      settings.accessKeyId = stored.accessKeyId;
      settings.secretAccessKey = stored.secretAccessKey;

      if (this.legacy && !this.writes.has(id)) {
        // Only a value loaded by a fresh Obsidian renderer can confirm an earlier write.
        await save(this.settingsData(settings, false));
        this.legacy = undefined;
        if (stored.migrationBackup) this.write(id, this.current(settings));
      }
    } catch {
      this.readFailed = !this.migrationPending;
      logger.warn('Could not load or finish migrating QStorage credentials. Restart Obsidian to retry.');
    }
  }

  change(settings: AittaSettings, credentials: Credentials): void {
    const id = this.secretId(true);
    if (!id) throw new Error('Credential storage unavailable');
    this.write(id, { ...credentials, migrationBackup: this.legacy });
    Object.assign(settings, credentials);
    this.readFailed = false;
  }

  settingsData(settings: AittaSettings, includeLegacy = true): object {
    const { accessKeyId, secretAccessKey, ...data } = settings;
    return { ...data, ...(includeLegacy ? this.legacy : undefined) };
  }

  private current({ accessKeyId, secretAccessKey }: Credentials): Credentials {
    return { accessKeyId, secretAccessKey };
  }

  private secretId(create: boolean): string | undefined {
    let namespace: unknown = this.app.loadLocalStorage(NAMESPACE_KEY);
    if (namespace == null && create) {
      namespace = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
        byte.toString(16).padStart(2, '0')).join('');
      this.app.saveLocalStorage(NAMESPACE_KEY, namespace);
      if (this.app.loadLocalStorage(NAMESPACE_KEY) !== namespace) {
        throw new Error('Could not save the credential namespace');
      }
    }
    if (namespace == null) return undefined;
    if (typeof namespace !== 'string' || !/^[0-9a-f]{32}$/.test(namespace)) {
      throw new Error('Invalid credential namespace');
    }
    return `aitta-${namespace}-credentials`;
  }

  private read(id: string): StoredCredentials | undefined {
    const value = this.app.secretStorage.getSecret(id);
    if (value === null) return undefined;
    const parsed: unknown = JSON.parse(value);
    if (!isCredentials(parsed)) throw new Error('Invalid stored credentials');
    const { migrationBackup } = parsed as StoredCredentials;
    if (migrationBackup !== undefined && !isCredentials(migrationBackup)) {
      throw new Error('Invalid migration backup');
    }
    return { ...this.current(parsed), migrationBackup };
  }

  private write(id: string, credentials: StoredCredentials): void {
    this.writes.add(id);
    const value = JSON.stringify(credentials);
    this.app.secretStorage.setSecret(id, value);
    if (this.app.secretStorage.getSecret(id) !== value) throw new Error('Could not store credentials');
  }
}
