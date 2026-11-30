import { TFolder, type Vault } from 'obsidian';
import { canonicalPath, icloudPlaceholderPath } from './path-names';

export const TRASH_PATH = '.trash/';
export const RESTORE_COMMAND = 'Restore deleted file';

export function recoveryNotice(retained: number): string {
  return retained > 0 ? `\nRecover retained copies with Aitta Sync: ${RESTORE_COMMAND}.` : '';
}

export interface TrashCopy {
  /** Exact object key relative to the vault prefix. */
  key: string;
  originalPath: string;
  deletedAt?: Date;
  lastModified?: Date;
  etag?: string;
}

export type RestoreResult =
  | { kind: 'restored'; path: string }
  | { kind: 'occupied'; alternative: string }
  | { kind: 'missing' }
  | { kind: 'changed' };

export function isRecoverablePath(path: string): boolean {
  // Reject hidden files (not indexed by Obsidian), traversal and names that
  // cannot round-trip through Obsidian and the supported file systems.
  return path.split('/').every(part => part && !part.startsWith('.') &&
    !/[\\:*?"<>|\x00-\x1f]/.test(part) && !/[ .]$/.test(part) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
}

/**
 * The path a trash object was deleted from, for any path including hidden
 * ones (`.obsidian/...`) that the restore command cannot open.
 */
export function trashOriginalPath(key: string): string | undefined {
  if (!key.startsWith(TRASH_PATH)) return;
  const relative = key.slice(TRASH_PATH.length);
  // New copies have a timestamp and a 16-byte hex nonce as their first folder.
  const version = /^(\d{13}-[a-f0-9]{32})\//.exec(relative);
  const originalPath = version ? relative.slice(version[0].length) : relative;
  return originalPath || undefined;
}

export function parseTrashCopy(key: string, lastModified?: Date, etag?: string): TrashCopy | undefined {
  const originalPath = trashOriginalPath(key);
  if (originalPath === undefined || !isRecoverablePath(originalPath)) return;
  const version = /^(\d{13}-[a-f0-9]{32})\//.exec(key.slice(TRASH_PATH.length));
  return {
    key,
    originalPath,
    deletedAt: version ? new Date(Number(version[1].slice(0, 13))) : lastModified,
    lastModified,
    etag,
  };
}

/** Resolve existing folder spellings and check each component of the destination. */
export async function inspectRestorePath(vault: Vault, remotePaths: string[], path: string) {
  const local = new Map(vault.getAllLoadedFiles().map(file => [canonicalPath(file.path), file]));
  const parts = path.split('/');
  const name = parts.pop()!;
  const missingFolders: string[] = [];
  let parent = '';
  let relative = '';
  for (const part of parts) {
    relative = relative ? relative + '/' + part : part;
    const indexed = local.get(relative);
    parent = indexed?.path ?? (parent ? parent + '/' + part : part);
    if ((indexed && !(indexed instanceof TFolder)) || remotePaths.includes(relative) ||
        await vault.adapter.exists(icloudPlaceholderPath(parent))) {
      return { kind: 'parent-blocked' } as const;
    }
    const stat = await vault.adapter.stat(parent);
    if (stat?.type === 'folder') continue;
    if (stat || await vault.adapter.exists(parent)) return { kind: 'parent-blocked' } as const;
    missingFolders.push(parent);
  }

  const actual = parent ? parent + '/' + name : name;
  if (local.has(path) || remotePaths.some(key => key === path || key.startsWith(path + '/')) ||
      await vault.adapter.exists(actual) || await vault.adapter.exists(icloudPlaceholderPath(actual))) {
    return { kind: 'occupied' } as const;
  }
  return { kind: 'available', actual, missingFolders } as const;
}

export async function suggestRestorePath(vault: Vault, remotePaths: string[], path: string, parentBlocked: boolean) {
  const slash = path.lastIndexOf('/');
  const folder = parentBlocked ? '' : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  const stem = dot < 0 ? name : name.slice(0, dot);
  const extension = dot < 0 ? '' : name.slice(dot);
  for (let i = 1; ; i++) {
    const candidate = folder + stem + (i === 1 ? ' (restored)' : ` (restored ${i})`) + extension;
    const destination = await inspectRestorePath(vault, remotePaths, candidate);
    if (destination.kind === 'available') return candidate;
    // A folder may have been replaced while checking names.
    if (destination.kind === 'parent-blocked') throw new Error('The destination folder changed. Try restoring again.');
  }
}
