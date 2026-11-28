/**
 * "Copy diagnostic report" button: gathers the report and puts it on the
 * clipboard. Where clipboard access is refused (some mobile webviews), the
 * report opens in a window to copy by hand.
 */

import { App, Modal, Notice, Platform, apiVersion } from 'obsidian';
import type QStorageSyncPlugin from './main';
import { buildDiagnosticReport } from './diagnostics';
import { recentLogLines } from './logger';

export function collectDiagnosticReport(plugin: QStorageSyncPlugin): string {
  const manager = plugin.autoSyncManager;
  const autoSyncState = !manager?.isEnabled()
    ? 'not running'
    : manager.isPaused()
      ? `paused${manager.getAutoPauseReason() ? ` (${manager.getAutoPauseReason()})` : ''}`
      : 'running';
  const platform: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(Platform)) {
    if (typeof value === 'boolean') platform[key] = value;
  }
  return buildDiagnosticReport({
    pluginVersion: plugin.manifest.version,
    obsidianVersion: apiVersion,
    platform,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    settings: plugin.settings,
    engineReady: plugin.syncEngine !== null,
    autoSyncState,
    lastSync: plugin.lastSync,
    logLines: recentLogLines(50),
    now: Date.now(),
  });
}

export async function copyDiagnosticReport(app: App, plugin: QStorageSyncPlugin): Promise<void> {
  const report = collectDiagnosticReport(plugin);
  try {
    await navigator.clipboard.writeText(report);
    new Notice('Diagnostic report copied. Check it before posting: it lists file names from the log.');
  } catch {
    new DiagnosticReportModal(app, report).open();
  }
}

class DiagnosticReportModal extends Modal {
  constructor(app: App, private report: string) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: 'Diagnostic report' });
    contentEl.createEl('p', { text: 'Copying was not allowed here. Select the text below and copy it by hand.' });
    const area = contentEl.createEl('textarea', { cls: 'qstorage-diagnostic-report' });
    area.value = this.report;
    area.readOnly = true;
    area.rows = 16;
    area.addEventListener('focus', () => area.select());
  }

  onClose() {
    this.contentEl.empty();
  }
}
