/**
 * Parser for the fixed-width tables that the package manager CLIs print.
 *
 * None of the supported package managers offers a reliable machine readable
 * output, so the tables are parsed deterministically instead of by loose
 * regular expressions:
 *
 *  1. The header row is located by finding the horizontal rule below it.
 *  2. The exact column boundaries are derived from the positions of the
 *     column headers.
 *  3. Every row is sliced with those boundaries.
 *
 * Because each CLI pads every column to the width of its widest cell, the
 * header positions describe every row of that table exactly. This also
 * survives cells that contain spaces, which a naive whitespace split would
 * not.
 */

export interface TableColumn {
  /** Header text, for example `Version`. */
  name: string;
  /** Inclusive start offset of the column within a row. */
  start: number;
  /** Exclusive end offset of the column within a row. */
  end: number;
}

export interface ParsedTable {
  columns: TableColumn[];
  /** Rows already split into cells, aligned with `columns`. */
  rows: string[][];
  /** Lines that were not part of the table (warnings, summaries, errors). */
  trailing: string[];
}

/** Matches the horizontal rule that the CLIs print under the header row. */
const SEPARATOR_RE = /^[-\s]{4,}$/;

/** ANSI escape sequences that some CLIs add to their output. */
const ANSI_RE = /\u001B\[[0-9;]*[A-Za-z]/g;

/**
 * Remove ANSI colour codes from CLI output.
 */
export function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, '');
}

export interface TableParseOptions {
  /**
   * Headers that all have to be present for the table to be recognised.
   * Defaults to every header.
   */
  required?: string[];
  /**
   * Decides whether a row is a data row. Defaults to "the row has content".
   */
  isRow?: (cells: string[], columns: TableColumn[]) => boolean;
}

/**
 * Find the header row and derive the column boundaries from it.
 */
function findHeader(
  lines: string[],
  headers: string[],
  required: string[],
): { headerIndex: number; columns: TableColumn[] } | null {
  for (let i = 0; i < lines.length; i += 1) {
    // The header is the line directly above the separator rule.
    const separator = lines[i + 1];
    if (separator === undefined) break;
    if (!SEPARATOR_RE.test(separator)) continue;

    const header = lines[i] ?? '';
    if (!header.trim()) continue;

    const positions: Array<{ name: string; index: number }> = [];
    for (const name of headers) {
      const index = header.indexOf(name);
      if (index === -1) continue;
      // The header token must stand on its own (not glued to another word).
      const before = index === 0 ? ' ' : header.charAt(index - 1);
      const after = header.charAt(index + name.length) || ' ';
      if (!/\s/.test(before) || !/\s/.test(after)) continue;
      positions.push({ name, index });
    }

    // All required columns have to be present, otherwise this is not the
    // table we are looking for.
    const found = new Set(positions.map((position) => position.name));
    if (!required.every((name) => found.has(name))) continue;
    positions.sort((a, b) => a.index - b.index);

    const columns: TableColumn[] = positions.map((position, idx) => {
      const next = positions[idx + 1];
      return {
        name: position.name,
        start: position.index,
        end: next ? next.index : Number.MAX_SAFE_INTEGER,
      };
    });

    return { headerIndex: i, columns };
  }
  return null;
}

/**
 * Split a row into cells using the column boundaries.
 */
function sliceRow(row: string, columns: TableColumn[]): string[] {
  return columns.map((column) => {
    if (column.start >= row.length) return '';
    const end = Math.min(column.end, row.length);
    return row.slice(column.start, end).trim();
  });
}

/**
 * Parse a fixed width table out of stdout.
 *
 * `headers` lists the column names in the order they appear. The table is
 * only recognised when the required columns are present.
 */
export function parseFixedWidthTable(
  stdout: string,
  headers: string[],
  options: TableParseOptions = {},
): ParsedTable {
  const lines = stripAnsi(stdout).split(/\r?\n/);
  const required = options.required ?? headers;
  const header = findHeader(lines, headers, required);

  if (!header) {
    return { columns: [], rows: [], trailing: lines.filter((line) => line.trim()) };
  }

  const rows: string[][] = [];
  const trailing: string[] = [];

  // Skip the header and the separator rule.
  for (let i = header.headerIndex + 2; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      if (rows.length > 0) break;
      continue;
    }
    if (SEPARATOR_RE.test(line)) continue;

    const cells = sliceRow(line, header.columns);
    const isRow = options.isRow ?? ((values: string[]) => values.some((cell) => cell.length > 0));

    if (isRow(cells, header.columns)) {
      rows.push(cells);
    } else {
      trailing.push(line.trim());
    }
  }

  return { columns: header.columns, rows, trailing };
}

/**
 * Convert a parsed table into objects keyed by the column names.
 */
export function toRecords(table: ParsedTable): Array<Record<string, string>> {
  return table.rows.map((cells) => {
    const record: Record<string, string> = {};
    table.columns.forEach((column, index) => {
      record[column.name] = cells[index] ?? '';
    });
    return record;
  });
}
