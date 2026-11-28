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
  /** Make every CopyObject fail (e.g. the trash copy before a deletion). */
  copyDown = false;
  /** Make every PutObject / UploadPart fail. */
  putDown = false;
  /** Every command name sent, in order. */
  log: string[] = [];
  private uploads = new Map<string, { key: string; meta: Record<string, string>; parts: Map<number, Uint8Array> }>();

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
    this.log.push(name);
    const notFound = (n: string) => Object.assign(new Error(n), { name: n, $metadata: { httpStatusCode: 404 } });
    switch (name) {
      case 'PutObjectCommand': {
        if (this.putDown) throw Object.assign(new Error('InternalError'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } });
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
      case 'CreateMultipartUploadCommand': {
        const id = `upload-${this.uploads.size + 1}`;
        this.uploads.set(id, { key: i.Key, meta: { ...(i.Metadata || {}) }, parts: new Map() });
        return { UploadId: id };
      }
      case 'UploadPartCommand': {
        if (this.putDown) throw Object.assign(new Error('InternalError'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } });
        this.uploads.get(i.UploadId)!.parts.set(i.PartNumber, new Uint8Array(i.Body));
        return { ETag: `"part-${i.PartNumber}"` };
      }
      case 'CompleteMultipartUploadCommand': {
        const u = this.uploads.get(i.UploadId)!;
        const parts = (i.MultipartUpload.Parts as Array<{ PartNumber: number }>).map(p => u.parts.get(p.PartNumber)!);
        const body = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
        let offset = 0;
        for (const p of parts) { body.set(p, offset); offset += p.byteLength; }
        this.objects.set(u.key, { body, meta: u.meta, lastModified: new Date(clock.now) });
        this.uploads.delete(i.UploadId);
        return {};
      }
      case 'AbortMultipartUploadCommand':
        this.uploads.delete(i.UploadId);
        return {};
      case 'CopyObjectCommand': {
        if (this.copyDown) throw Object.assign(new Error('InternalError'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } });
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

/**
 * How a file system treats Unicode forms of a name:
 * - 'exact': names are byte strings, NFC and NFD "Città" are two files
 *   (Windows, Android, Linux)
 * - 'insensitive': one file per name whatever the form, the name is stored as
 *   first written (APFS: iOS, macOS)
 * - 'decompose': like 'insensitive', but new names are stored as NFD
 *   (HFS+, and what iOS can report for files that came from a Mac)
 */
export type NameMode = 'exact' | 'insensitive' | 'decompose';

export class FakeVault {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  configDir = '.obsidian';
  /** Paths whose stat() returns null, e.g. a cloud placeholder or a file mid-rename. */
  unstatable = new Set<string>();
  /** iCloud evicted files: stat reports the real size, reading returns nothing. */
  evicted = new Set<string>();
  /** Folders created with mkdir (folders also exist implicitly through their files). */
  folders = new Set<string>();

  /** Desktop honours writeBinary's mtime option; assume some platforms do not. */
  constructor(public honorsMtimeOption = true, public names: NameMode = 'exact') {}

  /** The stored name for a path, honouring the file system's name mode. */
  resolve(p: string): string | undefined {
    if (this.files.has(p)) return p;
    if (this.names === 'exact') return undefined;
    const want = p.normalize('NFC');
    return [...this.files.keys()].find(k => k.normalize('NFC') === want);
  }

  /** Name a new file gets on disk. Parent folders keep their stored names. */
  private nameForNew(p: string): string {
    const existing = this.resolve(p);
    if (existing) return existing;
    if (this.names === 'exact') return p;
    const parts = p.split('/');
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const prefix = [...out, parts[i]].join('/');
      const want = prefix.normalize('NFC');
      const known = i < parts.length - 1
        ? [...this.allFolders()].find(f => f.normalize('NFC') === want)
        : undefined;
      out.push(known ? known.split('/').pop()! : this.names === 'decompose' ? parts[i].normalize('NFD') : parts[i]);
    }
    return out.join('/');
  }

  private allFolders(): Set<string> {
    const set = new Set(this.folders);
    for (const k of this.files.keys()) {
      const parts = k.split('/');
      for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
    }
    return set;
  }

  /** Like Obsidian: dot files and dot folders (.obsidian, .trash, iCloud placeholders) are not listed. */
  getFiles() {
    return [...this.files.keys()].filter(p => !p.split('/').some(s => s.startsWith('.'))).map(path => ({ path }));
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
      const key = this.resolve(p);
      if (key === undefined || this.unstatable.has(key)) return null;
      const f = this.files.get(key)!;
      return { type: 'file', mtime: f.mtime, ctime: f.mtime, size: f.data.byteLength };
    },
    exists: async (p: string) => {
      if (this.resolve(p) !== undefined) return true;
      const want = this.names === 'exact' ? p : p.normalize('NFC');
      return [...this.allFolders()].some(f => (this.names === 'exact' ? f : f.normalize('NFC')) === want);
    },
    readBinary: async (p: string) => {
      const key = this.resolve(p);
      if (key === undefined) throw new Error('ENOENT ' + p);
      if (this.evicted.has(key)) return new ArrayBuffer(0);
      return this.files.get(key)!.data.slice().buffer;
    },
    writeBinary: async (p: string, d: ArrayBuffer, opts?: { mtime?: number }) => {
      const mtime = this.honorsMtimeOption && opts?.mtime ? opts.mtime : clock.now;
      this.files.set(this.nameForNew(p), { data: new Uint8Array(d.slice(0)), mtime });
    },
    mkdir: async (p: string) => {
      if (!(await this.adapter.exists(p))) this.folders.add(this.nameForNew(p));
    },
    read: async (p: string) => {
      const f = this.files.get(p);
      if (!f) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return new TextDecoder().decode(f.data);
    },
    write: async (p: string, s: string) => {
      this.files.set(p, { data: new TextEncoder().encode(s), mtime: clock.now });
    },
    trashLocal: async (p: string) => {
      const key = this.resolve(p);
      const f = key === undefined ? undefined : this.files.get(key);
      if (f) { this.files.delete(key!); this.files.set(`.trash/${key}`, f); }
    },
  };

  /** The user saves a note (new names follow the file system's name mode). */
  edit(path: string, text: string) {
    this.files.set(this.nameForNew(path), { data: new TextEncoder().encode(text), mtime: clock.now });
  }
  remove(path: string) {
    const key = this.resolve(path);
    if (key !== undefined) this.files.delete(key);
  }
  text(path: string): string | undefined {
    const key = this.resolve(path);
    const f = key === undefined ? undefined : this.files.get(key);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }
  /** Listed note paths, exactly as stored. */
  notePaths(): string[] {
    return this.getFiles().map(f => f.path).sort();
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
