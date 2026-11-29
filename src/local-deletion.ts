import type { App } from 'obsidian';

/** Prefer the effective setting when the host exposes it, including mobile fallback. */
export function localTrashOption(app: App): unknown {
  const fileManager = app.fileManager as App['fileManager'] & { getTrashOption?(): unknown };
  const vault = app.vault as App['vault'] & { getConfig?(key: string): unknown };
  return fileManager?.getTrashOption?.() ?? vault.getConfig?.('trashOption');
}
