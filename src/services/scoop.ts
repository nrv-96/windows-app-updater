/**
 * Scoop integration.
 *
 * Scoop is a user level package manager, so its updates never need
 * administrator rights. Scoop is a PowerShell application; it is invoked
 * through `powershell -File <scoop.ps1>` instead of through the `scoop.cmd`
 * shim, because the shim routes the arguments through `cmd.exe` while the
 * direct invocation keeps them out of any command interpreter.
 */

import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { findOnPath, resolveExecutable, runCli, type CliRunResult } from './cli';
import { parseFixedWidthTable, toRecords } from './tableParser';

/** Scoop package names, for example `7zip` or `nodejs-lts`. */
const SCOOP_PACKAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export class InvalidScoopPackageError extends Error {}

export function assertScoopPackageId(packageId: string): string {
  if (typeof packageId !== 'string' || !SCOOP_PACKAGE_PATTERN.test(packageId)) {
    throw new InvalidScoopPackageError(`Invalid package identifier: ${String(packageId)}`);
  }
  return packageId;
}

/** Column headers of `scoop status`. */
const SCOOP_STATUS_HEADERS = [
  'Name',
  'Installed Version',
  'Latest Version',
  'Missing Dependencies',
  'Info',
];

/** Column headers of `scoop list`. */
const SCOOP_LIST_HEADERS = ['Name', 'Version', 'Source', 'Updated', 'Info'];

let cachedScriptPath: string | null = null;
let cachedShimPath: string | null = null;
let cachedPowerShell: string | null = null;

/**
 * Locate the Scoop PowerShell script.
 */
export function resolveScoopScript(): string | null {
  if (cachedScriptPath) return cachedScriptPath;

  const candidates: string[] = [];
  const userProfile = process.env.USERPROFILE;
  if (userProfile) {
    candidates.push(join(userProfile, 'scoop', 'apps', 'scoop', 'current', 'bin', 'scoop.ps1'));
  }
  const scoopHome = process.env.SCOOP;
  if (scoopHome) {
    candidates.push(join(scoopHome, 'apps', 'scoop', 'current', 'bin', 'scoop.ps1'));
  }

  const found = resolveExecutable(candidates, '');
  cachedScriptPath = found || null;
  return cachedScriptPath;
}

/**
 * Locate the Scoop shim, used when the PowerShell script cannot be found.
 */
async function resolveScoopShim(): Promise<string> {
  if (cachedShimPath) return cachedShimPath;

  const candidates: string[] = [];
  const userProfile = process.env.USERPROFILE;
  if (userProfile) {
    candidates.push(join(userProfile, 'scoop', 'shims', 'scoop.cmd'));
  }
  const direct = resolveExecutable(candidates, '');
  if (direct) {
    cachedShimPath = direct;
    return direct;
  }

  const onPath = await findOnPath('scoop.cmd');
  cachedShimPath = resolveExecutable(onPath, 'scoop');
  return cachedShimPath;
}

/**
 * Path of the PowerShell executable that is used to run Scoop.
 *
 * Scoop's own `scoop.cmd` shim prefers PowerShell 7 over Windows PowerShell,
 * and for good reason: some Windows PowerShell installations cannot load the
 * `Microsoft.PowerShell.Utility` module, which makes Scoop's hash check fail
 * with `Get-FileHash is not recognized`. The same order is used here.
 */
async function resolvePowerShell(): Promise<string> {
  if (cachedPowerShell) return cachedPowerShell;

  const candidates: string[] = [];
  const programFiles = process.env.ProgramFiles;
  if (programFiles) {
    const powershellRoot = join(programFiles, 'PowerShell');
    try {
      const versions = readdirSync(powershellRoot).sort();
      // Prefer the stable release over a preview build.
      versions.sort((a, b) => Number(b === '7') - Number(a === '7'));
      for (const entry of versions) {
        candidates.push(join(powershellRoot, entry, 'pwsh.exe'));
      }
    } catch {
      // PowerShell 7 is not installed, fall through to the other candidates.
    }
  }

  candidates.push(...(await findOnPath('pwsh.exe')));

  const systemRoot = process.env.SystemRoot;
  if (systemRoot) {
    candidates.push(
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
  }

  cachedPowerShell = resolveExecutable(candidates, 'powershell.exe');
  return cachedPowerShell;
}

/**
 * Run a Scoop command.
 */
export async function runScoop(
  args: string[],
  options: { timeoutMs?: number; onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<CliRunResult> {
  const script = resolveScoopScript();

  if (script) {
    const shell = await resolvePowerShell();
    return runCli({
      executable: shell,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
      timeoutMs: options.timeoutMs ?? 300_000,
      onLine: options.onLine ? (line) => options.onLine?.(line) : undefined,
      signal: options.signal,
    });
  }

  const shim = await resolveScoopShim();
  return runCli({
    executable: shim,
    args,
    timeoutMs: options.timeoutMs ?? 300_000,
    onLine: options.onLine ? (line) => options.onLine?.(line) : undefined,
    signal: options.signal,
  });
}

/** Read the Scoop version, or `null` when Scoop is not installed. */
export async function getScoopVersion(): Promise<string | null> {
  try {
    const result = await runScoop(['--version'], { timeoutMs: 60_000 });
    const match = /v(\d+\.\d+\.\d+)/i.exec(`${result.stdout}\n${result.stderr}`);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface ScoopPackage {
  /** Scoop package name, for example `jq`. */
  id: string;
  /** Version that is installed. */
  installedVersion: string;
  /** Version that is available, only set when the package is outdated. */
  availableVersion?: string;
  /** Additional information, for example `Held package` or `Manifest removed`. */
  info?: string;
}

/**
 * Parse the table that `scoop status` prints.
 *
 * The table only contains packages that need attention; a package with an
 * empty `Latest Version` column is not outdated but broken in some other way
 * (held, deprecated, missing dependencies, ...).
 */
export function parseScoopStatus(output: string): ScoopPackage[] {
  const table = parseFixedWidthTable(output, SCOOP_STATUS_HEADERS, {
    required: ['Name', 'Installed Version', 'Latest Version'],
    isRow: (cells) => (cells[0] ?? '').length > 0,
  });

  const packages: ScoopPackage[] = [];

  for (const record of toRecords(table)) {
    const id = (record.Name ?? '').trim();
    if (!SCOOP_PACKAGE_PATTERN.test(id)) continue;

    const installedVersion = (record['Installed Version'] ?? '').trim();
    const availableVersion = (record['Latest Version'] ?? '').trim();
    const info = (record.Info ?? '').trim();

    packages.push({
      id,
      installedVersion,
      availableVersion: availableVersion || undefined,
      info: info || undefined,
    });
  }

  return packages;
}

/**
 * Parse the table that `scoop list` prints.
 */
export function parseScoopList(output: string): ScoopPackage[] {
  const table = parseFixedWidthTable(output, SCOOP_LIST_HEADERS, {
    required: ['Name', 'Version'],
    isRow: (cells) => (cells[0] ?? '').length > 0,
  });

  const packages: ScoopPackage[] = [];

  for (const record of toRecords(table)) {
    const id = (record.Name ?? '').trim();
    if (!SCOOP_PACKAGE_PATTERN.test(id)) continue;
    packages.push({ id, installedVersion: (record.Version ?? '').trim() });
  }

  return packages;
}

/**
 * List the packages Scoop reports as outdated.
 */
export async function listScoopOutdated(timeoutMs = 300_000): Promise<ScoopPackage[]> {
  const result = await runScoop(['status'], { timeoutMs });
  return parseScoopStatus(result.stdout);
}

/**
 * List every package Scoop has installed.
 */
export async function listScoopPackages(timeoutMs = 300_000): Promise<ScoopPackage[]> {
  const result = await runScoop(['list'], { timeoutMs });
  return parseScoopList(result.stdout);
}

/**
 * Update a single Scoop package.
 *
 * The package name is always passed explicitly, because `scoop update` without
 * an argument updates Scoop itself.
 */
export async function updateScoopPackage(
  packageId: string,
  options: { onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<CliRunResult> {
  const id = assertScoopPackageId(packageId);
  return runScoop(['update', id], {
    timeoutMs: 30 * 60 * 1000,
    onLine: options.onLine,
    signal: options.signal,
  });
}
