/**
 * Chocolatey integration.
 *
 * Chocolatey is used as a secondary update engine next to WinGet. Only
 * packages that Chocolatey itself reports as outdated are shown, and only
 * Chocolatey is asked to perform the update.
 *
 * Chocolatey installs machine wide, so its commands need administrator rights.
 * The application therefore offers to restart itself elevated instead of
 * bypassing the elevation check.
 */

import { join } from 'node:path';
import { findOnPath, resolveExecutable, runCli, type CliRunResult } from './cli';

/** Chocolatey package identifiers, for example `googlechrome` or `vcredist140`. */
const CHOCO_PACKAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export class InvalidChocolateyPackageError extends Error {}

export function assertChocolateyPackageId(packageId: string): string {
  if (typeof packageId !== 'string' || !CHOCO_PACKAGE_PATTERN.test(packageId)) {
    throw new InvalidChocolateyPackageError(`Invalid package identifier: ${String(packageId)}`);
  }
  return packageId;
}

let cachedChocoPath: string | null = null;

/**
 * Locate the Chocolatey executable.
 *
 * The canonical install location is preferred over `PATH`, because a broken
 * app execution alias in `System32` can shadow the real program.
 */
export async function resolveChocoPath(): Promise<string> {
  if (cachedChocoPath) return cachedChocoPath;

  const candidates: string[] = [];
  const chocolateyInstall = process.env.ChocolateyInstall;
  if (chocolateyInstall) {
    candidates.push(join(chocolateyInstall, 'bin', 'choco.exe'));
  }
  const programData = process.env.ProgramData;
  if (programData) {
    candidates.push(join(programData, 'chocolatey', 'bin', 'choco.exe'));
  }
  const systemRoot = process.env.SystemRoot;
  if (systemRoot) {
    candidates.push(join(systemRoot, 'System32', 'chocolatey', 'bin', 'choco.exe'));
  }

  const direct = resolveExecutable(candidates, '');
  if (direct) {
    cachedChocoPath = direct;
    return direct;
  }

  const onPath = await findOnPath('choco.exe');
  cachedChocoPath = resolveExecutable(onPath, 'choco');
  return cachedChocoPath;
}

/** Run a Chocolatey command. */
export async function runChoco(
  args: string[],
  options: { timeoutMs?: number; onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<CliRunResult> {
  const executable = await resolveChocoPath();
  return runCli({
    executable,
    args,
    timeoutMs: options.timeoutMs ?? 120_000,
    onLine: options.onLine ? (line) => options.onLine?.(line) : undefined,
    signal: options.signal,
  });
}

/** Read the Chocolatey version, or `null` when Chocolatey is not installed. */
export async function getChocoVersion(): Promise<string | null> {
  try {
    const result = await runChoco(['--version'], { timeoutMs: 30_000 });
    const version = result.stdout.trim().split(/\r?\n/).pop()?.trim();
    return version || null;
  } catch {
    return null;
  }
}

export interface ChocoPackage {
  /** Chocolatey package id, for example `vlc`. */
  id: string;
  /** Version that is installed. */
  installedVersion: string;
  /** Version that is available, when the package is outdated. */
  availableVersion?: string;
  /** True when Chocolatey has the package pinned. */
  pinned: boolean;
}

/**
 * Parse the `id|version|available|pinned` output of `choco --limit-output`.
 */
export function parseLimitOutput(output: string): ChocoPackage[] {
  const packages: ChocoPackage[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('|')) continue;

    const fields = line.split('|').map((field) => field.trim());
    const id = fields[0] ?? '';
    if (!CHOCO_PACKAGE_PATTERN.test(id)) continue;

    const installedVersion = fields[1] ?? '';
    const availableVersion = fields[2] ?? '';
    const pinned = (fields[3] ?? '').toLowerCase() === 'true';

    packages.push({
      id,
      installedVersion,
      availableVersion: availableVersion || undefined,
      pinned,
    });
  }

  return packages;
}

/**
 * List every package Chocolatey has installed.
 */
export async function listChocoPackages(timeoutMs = 120_000): Promise<ChocoPackage[]> {
  const result = await runChoco(['list', '--limit-output', '--no-color'], { timeoutMs });
  return parseLimitOutput(result.stdout);
}

/**
 * List the packages Chocolatey reports as outdated.
 */
export async function listChocoOutdated(timeoutMs = 300_000): Promise<ChocoPackage[]> {
  const result = await runChoco(['outdated', '--limit-output', '--no-color'], { timeoutMs });
  return parseLimitOutput(result.stdout);
}

/**
 * Upgrade a single Chocolatey package.
 *
 * `-y` is mandatory: without it Chocolatey waits for a confirmation on stdin
 * and the call would hang.
 */
export async function upgradeChocoPackage(
  packageId: string,
  options: { onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<CliRunResult> {
  const id = assertChocolateyPackageId(packageId);
  return runChoco(['upgrade', id, '-y', '--no-progress'], {
    timeoutMs: 30 * 60 * 1000,
    onLine: options.onLine,
    signal: options.signal,
  });
}
