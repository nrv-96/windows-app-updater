/**
 * Measures the download progress of a package manager.
 *
 * None of the package managers writes a progress percentage to a pipe, they
 * only render a progress bar on a real console. The bytes that are actually
 * written to disk are therefore measured directly:
 *
 *  - WinGet downloads into `%TEMP%\WinGet\<package id>.<version>\`
 *  - Scoop downloads into `%USERPROFILE%\scoop\cache`
 *  - Chocolatey downloads into `%TEMP%\chocolatey`
 *
 * The file that grows between two polls is the download, and its size is the
 * number of bytes that have been transferred. Together with the size that was
 * resolved from the installer's content length this yields a percentage and
 * the number of remaining bytes.
 */

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface DownloadProgressInfo {
  /** Bytes that have been written so far. */
  downloadedBytes: number;
  /** Total size of the download, when it is known. */
  totalBytes: number | null;
  /** Progress in percent (0..100), when it can be calculated. */
  percent: number | null;
  /** Bytes that are still missing, when the total size is known. */
  remainingBytes: number | null;
}

export interface DownloadWatcherOptions {
  /** Directories that are watched for the growing download file. */
  directories: string[];
  /** Total size of the download, when it is known. */
  totalBytes: number | null;
  /** Called whenever new bytes were observed. */
  onProgress: (info: DownloadProgressInfo) => void;
  /** How often the directories are polled. */
  intervalMs?: number;
}

/**
 * List the files of a directory with their sizes.
 */
function listFiles(directory: string, into: Map<string, number>): void {
  let entries: string[] = [];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = join(directory, entry);
    let isDirectory = false;
    try {
      isDirectory = statSync(full).isDirectory();
    } catch {
      continue;
    }

    if (isDirectory) {
      listFiles(full, into);
      continue;
    }

    try {
      into.set(full, statSync(full).size);
    } catch {
      // The file may disappear while it is being replaced.
    }
  }
}

export class DownloadWatcher {
  private readonly directories: string[];
  private readonly totalBytes: number | null;
  private readonly onProgress: (info: DownloadProgressInfo) => void;
  private readonly intervalMs: number;

  /** The sizes seen during the previous poll. */
  private previous = new Map<string, number>();

  /** The largest size that has been observed so far. */
  private peak = 0;

  private timer: NodeJS.Timeout | null = null;

  constructor(options: DownloadWatcherOptions) {
    this.directories = options.directories;
    this.totalBytes = options.totalBytes;
    this.onProgress = options.onProgress;
    this.intervalMs = options.intervalMs ?? 250;
  }

  /**
   * Start watching. The first poll establishes the baseline.
   */
  start(): void {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
  }

  /**
   * Stop watching.
   */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private poll(): void {
    const current = new Map<string, number>();
    for (const directory of this.directories) {
      listFiles(directory, current);
    }

    let largest = 0;
    for (const size of current.values()) {
      if (size > largest) largest = size;
    }

    // Only a file that actually grew counts as progress.
    let grew = false;
    for (const [file, size] of current) {
      const before = this.previous.get(file) ?? 0;
      if (size > before) {
        grew = true;
        break;
      }
    }

    for (const [file, size] of current) {
      this.previous.set(file, size);
    }

    if (!grew || largest <= this.peak || largest === 0) return;

    this.peak = largest;

    const totalBytes = this.totalBytes;
    const percent = totalBytes ? Math.min(100, Math.round((largest / totalBytes) * 100)) : null;
    const remainingBytes = totalBytes ? Math.max(0, totalBytes - largest) : null;

    this.onProgress({ downloadedBytes: largest, totalBytes, percent, remainingBytes });
  }
}

/**
 * The directories a package manager downloads into.
 */
export function downloadDirectories(
  manager: 'winget' | 'chocolatey' | 'scoop',
  packageId?: string,
  version?: string,
): string[] {
  const temp = process.env.TEMP ?? process.env.TMP ?? '';
  const localTemp = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Temp')
    : temp;

  if (manager === 'winget') {
    const root = join(localTemp, 'WinGet');
    if (packageId && version) {
      return [join(root, `${packageId}.${version}`), root];
    }
    return [root];
  }

  if (manager === 'scoop') {
    const userProfile = process.env.USERPROFILE;
    const directories: string[] = [];
    if (userProfile) directories.push(join(userProfile, 'scoop', 'cache'));
    directories.push(temp);
    return directories;
  }

  return [join(temp, 'chocolatey'), temp];
}
