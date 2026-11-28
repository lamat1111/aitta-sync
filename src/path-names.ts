/**
 * File name identity across devices.
 *
 * The same note name can reach the plugin as different Unicode byte
 * sequences: iOS and macOS may report "Città" with a separate accent mark
 * (NFD, decomposed) while Windows, Android and the bucket usually hold the
 * single-character form (NFC, composed). Compared byte by byte, those look
 * like two different files, so one note could become two keys, be downloaded
 * as a duplicate, or look deleted.
 *
 * The sync logic therefore identifies every file by its NFC form (the
 * "canonical path": sync history, comparisons, plans). Reads and writes still
 * use the exact name that exists on disk or in the bucket, so a device never
 * creates a second copy of a file it already has.
 */

export function canonicalPath(path: string): string {
  return path.normalize('NFC');
}

/**
 * Where iOS keeps the placeholder for an iCloud file that is not downloaded:
 * "folder/Note.md" becomes "folder/.Note.md.icloud". Obsidian does not list
 * dot files, so without this check the note would look deleted.
 */
export function icloudPlaceholderPath(path: string): string {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  return `${dir}.${path.slice(slash + 1)}.icloud`;
}

/**
 * Maps canonical folder paths to the folder names that exist on this device,
 * so a downloaded file lands in the existing folder ("Città/" stored as NFD on
 * disk) instead of a second folder that differs only in its Unicode form.
 */
export class FolderNames {
  private folders = new Map<string, string>();

  /** Record every parent folder of a file that exists on disk. */
  addFile(actualPath: string): void {
    const parts = actualPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      const actual = parts.slice(0, i).join('/');
      const canonical = canonicalPath(actual);
      if (!this.folders.has(canonical)) this.folders.set(canonical, actual);
    }
  }

  /** On-disk path for a canonical file path that does not exist yet. */
  resolveNewFile(canonical: string): string {
    const slash = canonical.lastIndexOf('/');
    if (slash < 0) return canonical;
    // Longest known parent folder wins; the rest of the path is created as is.
    for (let end = slash; end > 0; end = canonical.lastIndexOf('/', end - 1)) {
      const actual = this.folders.get(canonical.slice(0, end));
      if (actual !== undefined) return actual + canonical.slice(end);
    }
    return canonical;
  }
}
