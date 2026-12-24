/**
 * Formatting helpers that are shared by the main process and the renderer.
 *
 * This module must not depend on Node.js, because the renderer bundle runs
 * in the browser context.
 */

/**
 * Format a number of bytes for the interface.
 *
 * `null`, `undefined` and negative values are shown as a dash.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;

  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}
