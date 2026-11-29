import type { Plugin } from 'obsidian';

export class SyncStatusBar {
  private item: HTMLElement;

  constructor(plugin: Plugin, private openSettings: () => void) {
    this.item = plugin.addStatusBarItem();
    this.item.addClass('qstorage-status-bar');
    this.item.setAttribute('role', 'button');
    this.item.tabIndex = 0;
    this.item.addEventListener('click', this.openSettings);
    this.item.addEventListener('keydown', this.onKeyDown);
  }

  render(status: { label: string; lastCheckedAt?: number; error?: string }): void {
    this.item.setText(`QSync: ${status.label}`);
    const lastCheck = status.lastCheckedAt
      ? `Last successful check: ${new Date(status.lastCheckedAt).toLocaleString()}`
      : 'No successful check yet';
    this.item.title = [status.label, lastCheck, status.error].filter(Boolean).join('\n');
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    this.openSettings();
  };

  destroy(): void {
    this.item.removeEventListener('click', this.openSettings);
    this.item.removeEventListener('keydown', this.onKeyDown);
    this.item.remove();
  }
}
