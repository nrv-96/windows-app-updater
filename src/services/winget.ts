/**
 * WinGet CLI integration.
 *
 * This is the primary update engine. The wrapper only takes care of finding
 * the executable and of the safe argument handling; the parsing lives in
 * `wingetParser.ts`.
 */

import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { resolveExecutable, runCli, type CliRunOptions, type CliRunResult } from './cli';

/** WinGet package identifiers, for example `Microsoft.VisualStudio.2022.Community`. */
const PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

/** Package source names, for example `winget` or `msstore`. */
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class InvalidArgumentError extends Error {}

export function assertPackageId(packageId: string): string {
  if (typeof packageId !== 'string' || !PACKAGE_ID_PATTERN.test(packageId)) {
    throw new InvalidArgumentError(`Invalid package identifier: ${String(packageId)}`);
  }
  return packageId;
}

export function assertSource(source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  if (!SOURCE_PATTERN.test(source)) {
    throw new InvalidArgumentError(`Invalid package source: ${source}`);
  }
  return source;
}

let cachedWingetPath: string | null = null;

/**
 * Locate the WinGet executable.
 *
 * WinGet is normally reached through the per-user app execution alias in
 * `%LOCALAPPDATA%\Microsoft\WindowsApps`. The real binary inside
 * `%ProgramFiles%\WindowsApps` is used as a fallback because it is present for
 * every user of the machine, not only for the one who installed the app.
 */
export function resolveWingetPath(): string {
  if (cachedWingetPath) return cachedWingetPath;

  const candidates: string[] = [];

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(join(localAppData, 'Microsoft', 'WindowsApps', 'winget.exe'));
  }

  const programFiles = process.env.ProgramFiles;
  if (programFiles) {
    const windowsApps = join(programFiles, 'WindowsApps');
    try {
      for (const entry of readdirSync(windowsApps)) {
        if (entry.startsWith('Microsoft.DesktopAppInstaller_')) {
          candidates.push(join(windowsApps, entry, 'winget.exe'));
        }
      }
    } catch {
      // The WindowsApps directory is protected; ignore and try the next option.
    }
  }

  cachedWingetPath = resolveExecutable(candidates, 'winget');
  return cachedWingetPath;
}

/** Run WinGet and collect its output. */
export function runWinget(options: Omit<CliRunOptions, 'executable'>): Promise<CliRunResult> {
  return runCli({ ...options, executable: resolveWingetPath() });
}

/** Read the WinGet version, or `null` when WinGet is not available. */
export async function getWingetVersion(): Promise<string | null> {
  try {
    const result = await runWinget({ args: ['--version'], timeoutMs: 20_000 });
    const version = result.stdout.trim() || result.stderr.trim();
    return version || null;
  } catch {
    return null;
  }
}
