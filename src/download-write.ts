import type { DataAdapter } from 'obsidian';
import { logger } from './logger';
import { canonicalPath, icloudPlaceholderPath } from './path-names';

export const DOWNLOAD_STAGING_DIR = '.pending-downloads';

/** New files can be installed by rename. Preserve a separate recovery copy
 * for an in-place overwrite so Obsidian keeps its open editor attached. */
export class DownloadWriter {
  readonly awaitingIndex = new Map<string, string>();
  private sequence = 0;
  private directoryReady?: Promise<void>;

  constructor(private adapter: DataAdapter, private directory: string) {}

  async recover(): Promise<void> {
    if (!(await this.adapter.exists(this.directory))) return;
    const { folders } = await this.adapter.list(this.directory);
    for (const folder of folders) {
      if (/\/retired-\d+-[a-z0-9]+-\d+$/.test(folder)) {
        await this.adapter.rmdir(folder, true);
      } else if (/\/write-\d+-[a-z0-9]+-\d+$/.test(folder)) {
        await this.settle(folder);
      }
    }
  }

  async write(path: string, content: ArrayBuffer, mtime: number, recheck: () => Promise<boolean>): Promise<void> {
    this.directoryReady ??= this.ensureDirectory().catch(error => {
      this.directoryReady = undefined;
      throw error;
    });
    await this.directoryReady;
    const folder = `${this.directory}/write-${Date.now()}-${Math.random().toString(36).slice(2)}-${++this.sequence}`;
    const original = `${folder}/original`;
    const incoming = `${folder}/incoming`;
    await this.adapter.mkdir(folder);
    let overwriteStarted = false;
    let written = false;
    try {
      await this.adapter.write(`${folder}/destination.json`, JSON.stringify(path));
      await this.adapter.writeBinary(incoming, content, mtime > 0 ? { mtime } : undefined);
      const hasOriginal = await recheck();
      if (!hasOriginal && await this.adapter.exists(icloudPlaceholderPath(path))) {
        throw new Error(`An iCloud placeholder appeared during the download: ${path}`);
      }
      if (hasOriginal) {
        const previous = await this.adapter.stat(path);
        if (!previous || previous.type !== 'file') throw new Error(`Cannot back up ${path}`);
        await this.adapter.copy(path, original);
        await this.adapter.write(`${folder}/original-mtime`, String(previous.mtime));
        await this.adapter.write(`${folder}/writing`, '');
        if (!(await recheck())) throw new Error(`File disappeared during download: ${path}`);
        overwriteStarted = true;
        await this.adapter.writeBinary(path, content, mtime > 0 ? { mtime } : undefined);
      } else {
        await this.adapter.rename(incoming, path);
      }
      written = true;
      this.awaitingIndex.set(canonicalPath(path), path);
    } finally {
      if (overwriteStarted && !written) await this.settle(folder);
      else await this.retire(folder);
    }
  }

  private async ensureDirectory(): Promise<void> {
    if (!(await this.adapter.exists(this.directory))) await this.adapter.mkdir(this.directory);
  }

  private async settle(folder: string): Promise<void> {
    const original = `${folder}/original`;
    if (await this.adapter.exists(`${folder}/writing`)) {
      const path: unknown = JSON.parse(await this.adapter.read(`${folder}/destination.json`));
      if (typeof path !== 'string' || path.split('/').some(segment => !segment || segment === '.' || segment === '..')
        || /[\\:\x00]/.test(path)) {
        throw new Error('Cannot recover a staged download with an invalid destination');
      }
      const saved = await this.adapter.readBinary(original);
      const incoming = await this.adapter.readBinary(`${folder}/incoming`);
      const current = await this.adapter.exists(path) ? await this.adapter.readBinary(path) : undefined;
      if (!current) {
        if (await this.adapter.exists(icloudPlaceholderPath(path))) {
          throw new Error(`Cannot recover ${path} while its iCloud placeholder exists`);
        }
        await this.restore(folder, path, saved);
      } else if (!sameBytes(current, saved) && !sameBytes(current, incoming)) {
        // Keep both versions when the destination differs from both expected
        // versions. It could be a partial write or an edit made after the quit.
        throw new Error(`An interrupted write needs review for ${path}. The original is preserved at ${original}.`);
      }
    }
    await this.retire(folder);
  }

  private async retire(folder: string): Promise<void> {
    // Move completed journals out of the recovery set before recursive
    // removal, which could itself be interrupted partway.
    const retired = folder.replace(/\/write-([^/]+)$/, '/retired-$1');
    await this.adapter.rename(folder, retired);
    await this.adapter.rmdir(retired, true);
  }

  private async restore(folder: string, path: string, saved: ArrayBuffer): Promise<void> {
    const mtime = Number(await this.adapter.read(`${folder}/original-mtime`));
    const restored = `${folder}/restored`;
    await this.adapter.writeBinary(restored, saved, mtime > 0 ? { mtime } : undefined);
    await this.adapter.rename(restored, path);
    this.awaitingIndex.set(canonicalPath(path), path);
    logger.info(`Restored the original after an interrupted download: ${path}`);
  }
}

function sameBytes(left: ArrayBuffer, right: ArrayBuffer): boolean {
  const expected = new Uint8Array(right);
  return left.byteLength === right.byteLength && new Uint8Array(left).every((byte, index) => byte === expected[index]);
}
