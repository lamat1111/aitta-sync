/**
 * File Exclusion Engine
 *
 * Handles pattern matching for excluding files from sync.
 * Supports glob patterns: *, **, ?, and literal strings.
 */

import type { ConfigSyncGroup, ExclusionConfig } from './sync-types';
import { canonicalPath } from './path-names';

/**
 * ExclusionEngine - File exclusion pattern matching with glob support
 *
 * Default exclusions (always active):
 * - .obsidian/workspace.json (EXCL-03)
 * - .obsidian/workspace-mobile.json (EXCL-03)
 * - .trash/** (EXCL-03)
 *
 * Programmatic exclusions (hardcoded, not user-visible):
 * - .obsidian/plugins/aitta-sync/sync-state.json (EXCL-07)
 * - the same file under the pre-rename plugin folder, still present in older vaults
 */
/** A path with a file or folder name starting with a dot. Obsidian never indexes these. */
export function isHiddenPath(path: string): boolean {
  return path.split('/').some(segment => segment.startsWith('.'));
}

/**
 * Files an operating system creates for itself inside synced hidden folders:
 * iCloud placeholders for evicted files (".name.icloud") and macOS ".DS_Store".
 */
function isDeviceOnlyFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name === '.DS_Store' || (name.startsWith('.') && name.endsWith('.icloud') && name.length > '..icloud'.length);
}

/**
 * Parse the "extra hidden folders" setting: one vault-relative folder per line.
 * Only folders whose path is hidden are kept (anything else is already synced
 * through Obsidian's index), and entries that climb out of the vault are dropped.
 */
export function parseHiddenFolders(text: string | undefined): string[] {
  const folders = new Set<string>();
  for (const line of (text ?? '').split('\n')) {
    const folder = canonicalPath(line.trim().replace(/^\/+|\/+$/g, ''));
    const segments = folder.split('/');
    if (!folder || segments.some(s => s === '' || s === '.' || s === '..')) continue;
    if (isHiddenPath(folder)) folders.add(folder);
  }
  return [...folders];
}

export class ExclusionEngine {
  private userPatterns: string[];
  private configPrefix: string;
  private hiddenFolders: string[];
  private defaultPatterns: string[] = [
    '.obsidian/workspace.json',
    '.obsidian/workspace-mobile.json',
    '.trash/**',
  ];
  private programmaticExclusions: string[] = [
    '.obsidian/plugins/aitta-sync/sync-state.json',
    '.obsidian/plugins/obsidian-qstorage-sync/sync-state.json',
  ];

  constructor(private config: ExclusionConfig, private downloadStaging?: string, pluginDir?: string, configDir = '.obsidian') {
    this.configPrefix = canonicalPath(configDir) + '/';
    const directories = new Set([
      '.obsidian/plugins/aitta-sync', '.obsidian/plugins/obsidian-qstorage-sync',
      `${configDir}/plugins/aitta-sync`, `${configDir}/plugins/obsidian-qstorage-sync`, pluginDir,
    ]);
    for (const dir of directories) {
      if (dir) this.programmaticExclusions.push(canonicalPath(`${dir}/data.json`), canonicalPath(`${dir}/sync-state.json`));
    }
    if (downloadStaging) this.downloadStaging = canonicalPath(downloadStaging);
    // Paths and patterns are compared in NFC, so "Città/**" matches however the device spells it.
    this.userPatterns = config.userPatterns.map(canonicalPath);
    this.hiddenFolders = (config.hiddenFolders ?? []).map(canonicalPath);
  }

  /**
   * Hidden paths are synced only inside the config folder and the extra hidden
   * folders this device lists. Everything else hidden (plugin caches such as
   * .smart-env, .git, editor folders) stays on each device, like Obsidian Sync.
   */
  isHiddenOutOfScope(rawPath: string): boolean {
    const path = canonicalPath(rawPath);
    if (!isHiddenPath(path) || path.startsWith(this.configPrefix)) return false;
    return !this.hiddenFolders.some(folder => path.startsWith(`${folder}/`));
  }

  /**
   * Folders Aitta must list straight from disk, because Obsidian's index never
   * contains them: the config folder (unless both config switches are off)
   * and the extra hidden folders.
   */
  diskRoots(): string[] {
    const roots: string[] = [];
    if (this.config.syncCommunityPlugins !== false || this.config.syncObsidianConfig !== false) {
      roots.push(this.configPrefix.slice(0, -1));
    }
    return [...roots, ...this.hiddenFolders];
  }

  /**
   * Whether nothing under this folder can be synced, so a disk walk can skip
   * it. User patterns are left to the per-file check: a glob that matches a
   * folder name does not always match the files inside it.
   */
  skipsFolder(rawFolder: string): boolean {
    const folder = `${canonicalPath(rawFolder)}/`;
    if (this.downloadStaging && folder.startsWith(`${this.downloadStaging}/`)) return true;
    const group = this.configSyncGroup(folder);
    return Boolean(group && this.config[group] === false);
  }

  /** Identify the scope of a canonical vault path under the active config folder. */
  configSyncGroup(path: string): ConfigSyncGroup | undefined {
    if (!path.startsWith(this.configPrefix)) return undefined;
    const relativePath = path.slice(this.configPrefix.length);
    return relativePath.startsWith('plugins/') || relativePath === 'community-plugins.json'
      ? 'syncCommunityPlugins'
      : 'syncObsidianConfig';
  }

  /**
   * Check if a file path matches any exclusion pattern
   *
   * @param filePath - Relative vault path to check
   * @returns true if file should be excluded from sync
   */
  isExcluded(rawPath: string): boolean {
    const filePath = canonicalPath(rawPath);
    if (this.downloadStaging && filePath.startsWith(`${this.downloadStaging}/`)) return true;
    if (this.isHiddenOutOfScope(filePath) || isDeviceOnlyFile(filePath)) return true;
    const group = this.configSyncGroup(filePath);
    if (group && this.config[group] === false) return true;
    // Check programmatic exclusions first (highest priority)
    for (const excluded of this.programmaticExclusions) {
      if (filePath === excluded) {
        return true;
      }
    }

    // Check default patterns
    for (const pattern of this.defaultPatterns) {
      if (this.matchGlob(pattern, filePath)) {
        return true;
      }
    }

    // Check user patterns
    for (const pattern of this.userPatterns) {
      if (this.matchGlob(pattern, filePath)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Validate a glob pattern
   *
   * @param pattern - Pattern to validate
   * @returns Validation result with error message if invalid
   */
  validatePattern(pattern: string): { valid: boolean; error?: string } {
    if (!pattern || pattern.trim() === '') {
      return { valid: false, error: 'Pattern cannot be empty' };
    }

    // Check for unclosed brackets
    let bracketDepth = 0;
    for (let i = 0; i < pattern.length; i++) {
      if (pattern[i] === '[') {
        bracketDepth++;
      } else if (pattern[i] === ']') {
        bracketDepth--;
        if (bracketDepth < 0) {
          return { valid: false, error: 'Unmatched closing bracket ]' };
        }
      }
    }
    if (bracketDepth > 0) {
      return { valid: false, error: 'Unclosed bracket [' };
    }

    // Check for unclosed braces
    let braceDepth = 0;
    for (let i = 0; i < pattern.length; i++) {
      if (pattern[i] === '{') {
        braceDepth++;
      } else if (pattern[i] === '}') {
        braceDepth--;
        if (braceDepth < 0) {
          return { valid: false, error: 'Unmatched closing brace }' };
        }
      }
    }
    if (braceDepth > 0) {
      return { valid: false, error: 'Unclosed brace {' };
    }

    return { valid: true };
  }

  /**
   * Get count of excluded files from a list
   *
   * @param filePaths - Array of file paths to check
   * @returns Number of paths that would be excluded
   */
  getExcludedCount(filePaths: string[]): number {
    return filePaths.filter(path => this.isExcluded(path)).length;
  }

  /**
   * Get default exclusion patterns (static method for UI display)
   *
   * @returns Array of default patterns
   */
  static getDefaultPatterns(): string[] {
    return [
      '.obsidian/workspace.json',
      '.obsidian/workspace-mobile.json',
      '.trash/**',
    ];
  }

  /**
   * Lightweight glob matcher
   *
   * Supports:
   * - * : matches any characters except /
   * - ** : matches any path segments (including /)
   * - ? : matches single character
   * - literals : exact string match
   *
   * @param pattern - Glob pattern
   * @param filePath - File path to test
   * @returns true if path matches pattern
   */
  private matchGlob(pattern: string, filePath: string): boolean {
    // Convert glob pattern to regex
    const regex = this.globToRegex(pattern);
    return regex.test(filePath);
  }

  /**
   * Convert glob pattern to RegExp
   *
   * @param pattern - Glob pattern
   * @returns Regular expression for matching
   */
  private globToRegex(pattern: string): RegExp {
    let regexStr = '^';
    let i = 0;

    while (i < pattern.length) {
      const char = pattern[i];

      if (char === '*') {
        // Check for **
        if (pattern[i + 1] === '*') {
          // ** matches any path segments
          regexStr += '.*';
          i += 2;
          // Skip optional trailing /
          if (pattern[i] === '/') {
            i++;
          }
        } else {
          // * matches any chars except /
          regexStr += '[^/]*';
          i++;
        }
      } else if (char === '?') {
        // ? matches single char
        regexStr += '.';
        i++;
      } else if (char === '.') {
        // Escape dot
        regexStr += '\\.';
        i++;
      } else if (char === '/' || char === '-' || char === '_') {
        // Literals that don't need escaping in character class
        regexStr += char;
        i++;
      } else if (/[a-zA-Z0-9]/.test(char)) {
        // Alphanumeric literals
        regexStr += char;
        i++;
      } else {
        // Escape other special regex chars
        regexStr += '\\' + char;
        i++;
      }
    }

    regexStr += '$';
    return new RegExp(regexStr);
  }
}
