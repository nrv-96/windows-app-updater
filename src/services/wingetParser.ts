/**
 * WinGet specific parsing helpers.
 *
 * The generic fixed width table parser lives in `tableParser.ts`; this module
 * only adds the WinGet column layout and the version normalisation.
 */

import { parseFixedWidthTable, toRecords, type ParsedTable } from './tableParser';

export { toRecords };
export type { ParsedTable };

/** Column headers used by `winget list` and `winget upgrade`. */
export const WINGET_HEADERS = ['Name', 'Id', 'Version', 'Available', 'Source'];

/**
 * Parse a WinGet table out of stdout.
 */
export function parseWingetTable(stdout: string): ParsedTable {
  // `winget list --id <id>` omits the Available column that the full list
  // and upgrade tables have, so Available must not be required.
  return parseFixedWidthTable(stdout, WINGET_HEADERS, {
    required: ['Name', 'Id', 'Version', 'Source'],
  });
}

/**
 * Normalise a version cell coming from WinGet.
 *
 * WinGet prefixes the installed version with a comparison operator when the
 * installed and available versions use different version schemes and cannot be
 * compared directly (`< 175.1.0.13416`, `> 1.8.10`). The marker is stripped
 * and reported separately so the UI can say "unknown" instead of showing a
 * misleading value.
 */
export function normaliseVersion(raw: string): { version: string; comparison: '<' | '>' | '=' | null } {
  const value = raw.trim();
  const match = /^(<=|>=|<|>|=)\s*(.*)$/.exec(value);
  if (!match) {
    return { version: value, comparison: null };
  }
  return { version: (match[2] ?? '').trim(), comparison: match[1] as '<' | '>' | '=' };
}
