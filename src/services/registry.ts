/**
 * Reader for the Windows "Add/Remove Programs" (ARP) registry keys.
 *
 * WinGet does not expose publisher or installation source in any of its
 * output, so the ARP registry is used as the authoritative local source for
 * that metadata. The registry is read with `reg.exe` which avoids adding a
 * native dependency to the packaged application.
 */

import { runProcess } from './process';

export type ArpScope = 'machine' | 'user';

export interface ArpEntry {
  /** Full registry path of the uninstall sub key. */
  key: string;
  /** Last segment of the key, which WinGet exposes as `ARP\...\keyName`. */
  keyName: string;
  scope: ArpScope;
  displayName?: string;
  displayVersion?: string;
  publisher?: string;
  installSource?: string;
  installLocation?: string;
  uninstallString?: string;
  /** True when the entry was installed through MSI. */
  windowsInstaller: boolean;
}

const UNINSTALL_KEYS: Array<{ path: string; scope: ArpScope }> = [
  {
    path: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    scope: 'machine',
  },
  {
    path: 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    scope: 'machine',
  },
  {
    path: 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    scope: 'user',
  },
];

/**
 * `reg.exe` prints one value per line as
 * `    <name>    <type>    <value>` separated by four spaces.
 */
const VALUE_LINE = /^\s{4}(.+?)\s{4}(REG_[A-Z_]+)\s{4}(.*)$/;

function parseRegOutput(output: string, scope: ArpScope): ArpEntry[] {
  const entries: ArpEntry[] = [];
  let current: ArpEntry | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;

    if (/^HKEY_/i.test(rawLine.trim())) {
      const key = rawLine.trim();
      current = {
        key,
        keyName: key.slice(key.lastIndexOf('\\') + 1),
        scope,
        windowsInstaller: false,
      };
      entries.push(current);
      continue;
    }

    if (!current) continue;

    const match = VALUE_LINE.exec(rawLine);
    if (!match) continue;

    const name = (match[1] ?? '').trim();
    const type = (match[2] ?? '').toUpperCase();
    const value = (match[3] ?? '').trim();
    if (!value || type === 'REG_BINARY') continue;

    switch (name.toLowerCase()) {
      case 'displayname':
        current.displayName = value;
        break;
      case 'displayversion':
        current.displayVersion = value;
        break;
      case 'publisher':
        current.publisher = value;
        break;
      case 'installsource':
        current.installSource = value;
        break;
      case 'installlocation':
        current.installLocation = value;
        break;
      case 'uninstallstring':
        current.uninstallString = value;
        break;
      case 'windowsinstaller':
        current.windowsInstaller = value === '1';
        break;
      default:
        break;
    }
  }

  return entries;
}

/**
 * Read every ARP entry from the machine and the current user.
 */
export async function readArpEntries(): Promise<ArpEntry[]> {
  const results = await Promise.all(
    UNINSTALL_KEYS.map(async (definition) => {
      const result = await runProcess('reg.exe', ['query', definition.path, '/s'], 60_000);
      if (result.exitCode !== 0 && !result.stdout.includes('HKEY_')) return [];
      return parseRegOutput(result.stdout, definition.scope);
    }),
  );

  const seen = new Set<string>();
  const merged: ArpEntry[] = [];

  for (const entry of results.flat()) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    if (!entry.displayName) continue;
    merged.push(entry);
  }

  return merged;
}

/** Normalise a name so that casing and spacing differences do not matter. */
export function normaliseName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Normalise a name so that only letters and digits remain.
 *
 * Chocolatey and Scoop use short package ids (`googlechrome`, `7zip`) while
 * Windows uses display names (`Google Chrome`, `7-Zip 26.02 (x64)`), so the
 * compact form is used to match the two.
 */
export function compactName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Normalise a version so that `1.2.3` and `1.2.3.0` can be compared loosely. */
export function normaliseVersion(value: string): string {
  return value.trim().replace(/^v/i, '').replace(/\s+/g, '');
}

/**
 * Index ARP entries for fast lookups.
 */
export interface ArpIndex {
  byKeyName: Map<string, ArpEntry>;
  byDisplayName: Map<string, ArpEntry[]>;
  byCompactName: Map<string, ArpEntry[]>;
  all: ArpEntry[];
}

export function buildArpIndex(entries: ArpEntry[]): ArpIndex {
  const byKeyName = new Map<string, ArpEntry>();
  const byDisplayName = new Map<string, ArpEntry[]>();
  const byCompactName = new Map<string, ArpEntry[]>();

  const add = (index: Map<string, ArpEntry[]>, key: string, entry: ArpEntry): void => {
    const bucket = index.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      index.set(key, [entry]);
    }
  };

  for (const entry of entries) {
    byKeyName.set(entry.keyName.toLowerCase(), entry);

    const name = entry.displayName ? normaliseName(entry.displayName) : '';
    if (name) add(byDisplayName, name, entry);

    const compact = entry.displayName ? compactName(entry.displayName) : '';
    if (compact) add(byCompactName, compact, entry);
  }

  return { byKeyName, byDisplayName, byCompactName, all: entries };
}

/**
 * Pick the entry that best matches the expected version.
 */
function preferVersionMatch(entries: ArpEntry[], version: string): ArpEntry | undefined {
  if (entries.length === 0) return undefined;
  if (entries.length === 1) return entries[0];
  if (!version) return entries[0];

  const normalised = normaliseVersion(version);
  const match = entries.find(
    (entry) => normaliseVersion(entry.displayVersion ?? '') === normalised,
  );
  return match ?? entries[0];
}

/**
 * Find the ARP entry that describes a package.
 *
 * The lookup order is:
 *  1. WinGet's ARP identifier (`ARP\Machine\X86\{GUID}`) which points at the
 *     exact registry key.
 *  2. An exact display name match, preferring the entry with the same version
 *     when several entries share a display name.
 *  3. A prefix match combined with a matching display version, which covers
 *     the common case where WinGet appends the version to the display name.
 */
export function findArpEntry(
  index: ArpIndex,
  candidate: { name: string; packageId: string; version: string },
): ArpEntry | undefined {
  const id = candidate.packageId ?? '';

  if (id.toLowerCase().startsWith('arp\\')) {
    const keyName = id.slice(id.lastIndexOf('\\') + 1).toLowerCase();
    const direct = index.byKeyName.get(keyName);
    if (direct) return direct;
  }

  const name = normaliseName(candidate.name);
  if (!name) return undefined;

  const exact = index.byDisplayName.get(name);
  if (exact) return preferVersionMatch(exact, candidate.version);

  // Chocolatey and Scoop use short ids; match them against the compact form
  // of the Windows display name.
  const compact = compactName(candidate.name);
  if (compact.length >= 3) {
    const direct = index.byCompactName.get(compact);
    if (direct) return preferVersionMatch(direct, candidate.version);

    const contains = index.all.filter((entry) => {
      if (!entry.displayName) return false;
      const entryCompact = compactName(entry.displayName);
      return entryCompact.includes(compact) || compact.includes(entryCompact);
    });
    const partial = preferVersionMatch(contains, candidate.version);
    if (partial) return partial;
  }

  const version = normaliseVersion(candidate.version);
  let fallback: ArpEntry | undefined;

  for (const entry of index.all) {
    if (!entry.displayName) continue;
    const entryName = normaliseName(entry.displayName);
    const isPrefix =
      entryName.startsWith(name) ||
      name.startsWith(entryName) ||
      entryName.replace(/\s*\([^)]*\)\s*$/, '') === name.replace(/\s*\([^)]*\)\s*$/, '');

    if (!isPrefix) continue;

    if (version && normaliseVersion(entry.displayVersion ?? '') === version) {
      return entry;
    }
    if (!fallback) fallback = entry;
  }

  return fallback;
}
