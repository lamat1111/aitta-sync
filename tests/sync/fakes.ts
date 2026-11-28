/**
 * In-memory stand-ins for QStorage and an Obsidian vault, so the plugin's real
 * sync code can run in Node. Behaviour that matters for sync is modelled on the
 * real thing: a vault write stamps mtime = "now" unless the platform honours
 * the mtime option, and S3 sets LastModified on every put.
 */
import { SyncEngine } from '../../src/sync-engine';

export const clock = { now: 1_700_000_000_000 };
export const tick = (ms = 60_000) => { clock.now += ms; };

type Obj = { body: Uint8Array; meta: Record<string, string>; lastModified: Date };

export class FakeS3 {
  objects = new Map<string, Obj>();
  /** Runs during a GetObject, to simulate the user editing while a download is in flight. */
  onGet: ((key: string) => void) | null = null;
  /** Number of GetObject calls, to check what gets downloaded. */
  gets = 0;
  /**
   * Behave like Obsidian on Android: a HEAD on a missing object fails as a
   * network error ("IOException Stream closed") instead of a 404.
   */
  androidHead = false;
  /** Make every ListObjectsV2 fail, to simulate a real outage. */
  listDown = false;

  /** Put an object the way another tool would: no x-amz-meta-mtime. */
  putForeign(key: string, text: string) {
    this.objects.set(key, { body: new TextEncoder().encode(text), meta: {}, lastModified: new Date(clock.now) });
  }

  text(key: string): string | undefined {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.body) : undefined;
  }

  async send(cmd: any): Promise<any> {
    const name = cmd.constructor.name.replace(/[0-9]+$/, '');
    const i = cmd.input;
    const notFound = (n: string) => Object.assign(new Error(n), { name: n, $metadata: { httpStatusCode: 404 } });
    switch (name) {
      case 'PutObjectCommand': {
        const body = typeof i.Body === 'string' ? new TextEncoder().encode(i.Body) : new Uint8Array(i.Body);
        this.objects.set(i.Key, { body, meta: { ...(i.Metadata || {}) }, lastModified: new Date(clock.now) });
        return {};
      }
      case 'GetObjectCommand': {
        const o = this.objects.get(i.Key);
        if (!o) throw notFound('NoSuchKey');
        this.gets++;
        this.onGet?.(i.Key);
        return {
          Metadata: o.meta,
          LastModified: o.lastModified,
          Body: {
            transformToByteArray: async () => o.body.slice(),
            transformToString: async () => new TextDecoder().decode(o.body),
          },
        };
      }
      case 'HeadObjectCommand': {
        const o = this.objects.get(i.Key);
        if (!o && this.androidHead) {
          throw Object.assign(new Error('Network error: Request Failed. IOException Stream closed'), { name: 'NetworkError' });
        }
        if (!o) throw notFound('NotFound');
        return { Metadata: o.meta, LastModified: o.lastModified, ContentLength: o.body.byteLength, ETag: '"x"' };
      }
      case 'DeleteObjectCommand':
        this.objects.delete(i.Key);
        return {};
      case 'CopyObjectCommand': {
        // Like QStorage (measured 2026-11-28): CopySource is read literally,
        // without URL decoding, and any non-ASCII character is rejected.
        const source: string = i.CopySource;
        if (/[^\x20-\x7e]/.test(source)) {
          throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        const key = source.slice(source.indexOf('/') + 1);
        const o = this.objects.get(key);
        if (!o) throw notFound('NoSuchKey');
        const meta = i.MetadataDirective === 'REPLACE' ? { ...(i.Metadata || {}) } : { ...o.meta };
        this.objects.set(i.Key, { body: o.body.slice(), meta, lastModified: new Date(clock.now) });
        return {};
      }
      case 'ListObjectsV2Command':
        if (this.listDown) {
          throw Object.assign(new Error('Network error: offline'), { name: 'NetworkError' });
        }
        return {
          Contents: [...this.objects.entries()]
            .filter(([k]) => k.startsWith(i.Prefix || ''))
            .map(([k, o]) => ({ Key: k, Size: o.body.byteLength, LastModified: o.lastModified })),
        };
    }
    throw new Error('FakeS3: unsupported ' + name);
  }
}

export class FakeVault {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  configDir = '.obsidian';
  /** Paths whose stat() returns null, e.g. a cloud placeholder or a file mid-rename. */
  unstatable = new Set<string>();

  /** Desktop honours writeBinary's mtime option; assume some platforms do not. */
  constructor(public honorsMtimeOption = true) {}

  getFiles() {
    return [...this.files.keys()].filter(p => !p.startsWith('.obsidian/')).map(path => ({ path }));
  }
  getAbstractFileByPath(path: string) {
    return this.files.has(path) ? { path } : null;
  }
  async trash(file: { path: string }, _system: boolean) {
    const f = this.files.get(file.path)!;
    this.files.delete(file.path);
    this.files.set(`.trash/${file.path}`, f);
  }

  adapter = {
    stat: async (p: string) => {
      if (this.unstatable.has(p)) return null;
      const f = this.files.get(p);
      return f ? { type: 'file', mtime: f.mtime, ctime: f.mtime, size: f.data.byteLength } : null;
    },
    exists: async (p: string) => this.files.has(p) || [...this.files.keys()].some(k => k.startsWith(p + '/')),
    readBinary: async (p: string) => {
      const f = this.files.get(p);
      if (!f) throw new Error('ENOENT ' + p);
      return f.data.slice().buffer;
    },
    writeBinary: async (p: string, d: ArrayBuffer, opts?: { mtime?: number }) => {
      const mtime = this.honorsMtimeOption && opts?.mtime ? opts.mtime : clock.now;
      this.files.set(p, { data: new Uint8Array(d.slice(0)), mtime });
    },
    mkdir: async () => {},
    read: async (p: string) => {
      const f = this.files.get(p);
      if (!f) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return new TextDecoder().decode(f.data);
    },
    write: async (p: string, s: string) => {
      this.files.set(p, { data: new TextEncoder().encode(s), mtime: clock.now });
    },
    trashLocal: async (p: string) => {
      const f = this.files.get(p);
      if (f) { this.files.delete(p); this.files.set(`.trash/${p}`, f); }
    },
  };

  edit(path: string, text: string) {
    this.files.set(path, { data: new TextEncoder().encode(text), mtime: clock.now });
  }
  remove(path: string) {
    this.files.delete(path);
  }
  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }
  notePaths(): string[] {
    return this.getFiles().map(f => f.path).filter(p => !p.startsWith('.trash/')).sort();
  }
}

export interface DeviceOptions {
  prefix?: string;
  bucket?: string;
  excludePatterns?: string;
}

export async function makeDevice(s3: FakeS3, vault: FakeVault, opts: DeviceOptions = {}) {
  const plugin: any = {
    settings: {
      accessKeyId: 'test', secretAccessKey: 'test',
      bucketName: opts.bucket ?? 'bucket',
      bucketPrefix: opts.prefix ?? 'vault/',
      excludePatterns: opts.excludePatterns ?? '',
    },
    app: { vault },
    manifest: { id: 'obsidian-qstorage-sync', dir: '.obsidian/plugins/obsidian-qstorage-sync' },
  };
  const engine = new SyncEngine(plugin, () => s3 as any);
  await engine.initialize();
  return engine;
}

export type Engine = Awaited<ReturnType<typeof makeDevice>>;

export function count(plan: any) {
  return {
    uploads: plan.uploads.length,
    downloads: plan.downloads.length,
    deletions: plan.deletions.length,
    localDeletions: plan.localDeletions.length,
    conflicts: plan.conflicts.length,
  };
}

export const NO_CHANGES = { uploads: 0, downloads: 0, deletions: 0, localDeletions: 0, conflicts: 0 };

/** Analyze and execute, then let a little time pass. */
export async function sync(engine: Engine) {
  const plan = await engine.analyze();
  const result = await engine.executePlan(plan);
  tick(5_000);
  return { plan, result };
}
