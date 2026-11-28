/**
 * Plugin log: writes to the developer console and keeps the most recent lines
 * in memory for the diagnostic report. Mobile has no console a tester can
 * open, so this buffer is how problems on a phone get reported.
 *
 * Lines are kept unredacted in memory (they never leave the device on their
 * own); buildDiagnosticReport redacts them before anything is copied.
 */

const PREFIX = '[QStorage Sync]';
export const MAX_LOG_LINES = 200;

const buffer: string[] = [];

function describe(value: unknown): string {
  if (value instanceof Error) {
    // Name and message only: SDK errors carry the raw response, headers included.
    return `${value.name}: ${value.message}`;
  }
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json.length > 500 ? `${json.slice(0, 500)}...` : json;
  } catch {
    return String(value);
  }
}

function record(level: 'INFO' | 'WARN' | 'ERROR', args: unknown[]): void {
  buffer.push(`${new Date().toISOString()} ${level} ${args.map(describe).join(' ')}`);
  if (buffer.length > MAX_LOG_LINES) buffer.splice(0, buffer.length - MAX_LOG_LINES);
}

export const logger = {
  info(...args: unknown[]): void {
    record('INFO', args);
    console.log(PREFIX, ...args);
  },
  warn(...args: unknown[]): void {
    record('WARN', args);
    console.warn(PREFIX, ...args);
  },
  error(...args: unknown[]): void {
    record('ERROR', args);
    console.error(PREFIX, ...args);
  },
};

/** The last `count` log lines, oldest first. */
export function recentLogLines(count = 50): string[] {
  return buffer.slice(-count);
}

export function clearLog(): void {
  buffer.length = 0;
}
