/**
 * The update engine.
 *
 * Every update is performed by the package manager that owns the package.
 * The engine only decides which package to update next, keeps track of what
 * is currently running and translates the manager's output into a readable
 * status.
 *
 * Invariants:
 *  - A package is never updated twice at the same time.
 *  - A single update and a batch update can never run at the same time.
 *  - Nothing is ever installed or upgraded without an explicit user action.
 *  - No installer hash check, publisher verification or security prompt is
 *    bypassed.
 */

import { assertPackageId, assertSource, runWinget } from './winget';
import { normaliseVersion, parseWingetTable, toRecords } from './wingetParser';
import { upgradeChocoPackage } from './chocolatey';
import { updateScoopPackage } from './scoop';
import { DownloadWatcher, downloadDirectories } from './download';
import { formatBytes } from '../utils/format';
import type {
  PackageManager,
  UpdateOutcome,
  UpdateProgress,
  UpdateState,
} from '../types';

/** Maximum time a single package upgrade may take. */
const PACKAGE_TIMEOUT_MS = 20 * 60 * 1000;

export interface UpdateRequest {
  manager: PackageManager;
  packageId: string;
  name: string;
  /** The WinGet source the package came from, used to disambiguate the id. */
  source?: 'winget' | 'msstore';
  /** The version that will be installed, used to locate the download. */
  availableVersion?: string;
}

export interface UpdateEngineOptions {
  /** Called whenever the state of a package changes. */
  onProgress?: (progress: UpdateProgress) => void;
  /**
   * Reports whether the application currently runs with administrator rights.
   *
   * Chocolatey needs them. Without this check Chocolatey would first ask the
   * user whether it should continue anyway, which blocks for 20 seconds
   * before it fails with an access error.
   */
  isElevated?: () => boolean | Promise<boolean>;
  /**
   * Returns the download size of an update when it is known.
   *
   * The size turns the number of downloaded bytes into a percentage and the
   * number of remaining bytes.
   */
  getSize?: (
    manager: PackageManager,
    packageId: string,
    version?: string,
  ) => number | null;
  /**
   * Resolves the download size of an update when it is not known yet.
   */
  resolveSize?: (
    manager: PackageManager,
    packageId: string,
    version?: string,
  ) => Promise<number | null>;
}

interface Classification {
  success: boolean;
  message: string;
  requiresAdmin: boolean;
  requiresManual: boolean;
}

/**
 * Lines that the package managers print while they work and that therefore
 * never carry the reason for a failure.
 */
const NOISE_LINE =
  /^(found\b|installing\b|upgrading\b|downloading\b|removing\b|successfully\b|applicable\b|installer hash\b|skipping\b|the following\b|notes?:|warning:|progress:|creating\b|verifying\b|install completed\b|deleting\b|relocating\b|updating\b|checking\b|resolving\b|installing '|was installed successfully)/i;

/**
 * Extract the line that explains a failure from the manager's output.
 */
export function extractFailureReason(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const meaningful = lines.filter(
    (line) => !NOISE_LINE.test(line) && !/^\d+(\.\d+)?%$/.test(line) && !/^https?:\/\//i.test(line),
  );

  const reason = meaningful[meaningful.length - 1];
  if (!reason) return null;

  // Keep the message to a single readable sentence.
  const sentence = reason.replace(/\s+/g, ' ').trim();
  return sentence.length > 240 ? `${sentence.slice(0, 237)}...` : sentence;
}

/**
 * Patterns that mean the operation needs administrator rights.
 *
 * The wording differs per manager and per installer:
 *  - Chocolatey: `Chocolatey detected you are not running from an elevated command shell`
 *  - Windows Installer: `administrator privileges are required` (0x80073d28)
 */
const ELEVATION_PATTERNS = [
  'not running from an elevated command shell',
  'requires elevation',
  'requires administrative',
  'administrator rights',
  'administrator privileges',
  'privileges are required',
  'requires privileges',
  'requires administrator',
  'run as administrator',
  '0x80073d28',
  'elevat',
];

/**
 * Patterns that mean the installer could not be verified.
 */
const HASH_PATTERNS = ['hash', 'checksum', 'signature'];

/**
 * The result a package manager reports about the update it just performed.
 */
type ManagerOutcome = 'updated' | 'uptodate' | 'notapplicable' | 'none';

/**
 * Recognise the result of an update from the manager's output.
 *
 * The wording differs per manager:
 *  - WinGet: `Successfully upgraded: <package>`
 *  - Chocolatey: `Chocolatey upgraded 1/1 packages.` The count matters,
 *    because `0/0 packages` is printed when the upgrade failed.
 *  - Scoop: `'<package>' (1.8.2) was installed successfully!` and
 *    `Latest versions for all apps are installed!` when there was nothing to do.
 */
function detectOutcome(text: string, manager: PackageManager): ManagerOutcome {
  if (manager === 'chocolatey') {
    if (/chocolatey upgraded\s+([1-9]\d*)\/\d+\s+packages/i.test(text)) return 'updated';
    return 'none';
  }

  if (manager === 'scoop') {
    if (/(was|is)\s+(installed|updated)\s+successfully/i.test(text)) return 'updated';
    if (
      /latest version/i.test(text) ||
      /already installed/i.test(text) ||
      /everything is ok/i.test(text) ||
      /no outdated apps/i.test(text)
    ) {
      return 'uptodate';
    }
    return 'none';
  }

  if (/successfully upgraded|successfully installed/i.test(text)) return 'updated';

  // A newer version exists, but it does not fit this system. That is not the
  // same as being up to date, and the package must not disappear from the
  // list.
  if (/does not apply to your system or requirements/i.test(text)) return 'notapplicable';

  if (/no applicable upgrade found/i.test(text)) return 'uptodate';

  return 'none';
}

/**
 * Translate the output of a package manager into a readable result.
 */
export function classifyResult(
  output: string,
  exitCode: number | null,
  timedOut: boolean,
  manager: PackageManager = 'winget',
): Classification {
  const text = output.toLowerCase();
  const reason = extractFailureReason(output);

  if (timedOut) {
    return {
      success: false,
      message: 'The update timed out and was stopped. Try again.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  if (text.includes('install technology is different')) {
    return {
      success: false,
      message:
        'The new version uses a different installer type than the installed one. Update this application from its own updater.',
      requiresAdmin: false,
      requiresManual: true,
    };
  }

  // A package that is still running cannot be replaced: Windows Installer
  // (1603) and MSIX registration (0x80073D02, "apps need to be closed")
  // fail even though the manager may print success lines for the download
  // and staging steps and exit 0. This must win over the success detection
  // below, or the row falsely reports "Updated successfully" while the
  // installed version never changed.
  if (
    text.includes('0x80073d02') ||
    text.includes('need to be closed') ||
    text.includes('application is still running') ||
    text.includes('close the application') ||
    text.includes('being used by another process') ||
    text.includes('0x80070020') ||
    text.includes('sharing violation')
  ) {
    return {
      success: false,
      message:
        'The app is still running, so its files cannot be replaced. Close it and try again.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  // The result of the update is detected before the exit code is looked at,
  // because some installers report a non-zero exit code after they have
  // already replaced the program.
  const outcome = detectOutcome(text, manager);
  if (outcome === 'updated') {
    return {
      success: true,
      message: 'Updated successfully.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }
  if (outcome === 'uptodate') {
    return {
      success: true,
      message: 'Already up to date.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }
  if (outcome === 'notapplicable') {
    return {
      success: false,
      message:
        'A newer version exists, but it does not apply to this system. Update this application from its own updater.',
      requiresAdmin: false,
      requiresManual: true,
    };
  }

  if (ELEVATION_PATTERNS.some((pattern) => text.includes(pattern))) {
    return {
      success: false,
      message:
        'This update needs administrator rights. Start Windows App Updater as administrator and try again.',
      requiresAdmin: true,
      requiresManual: false,
    };
  }

  if (
    HASH_PATTERNS.some((pattern) => text.includes(pattern)) &&
    (text.includes('verification') || text.includes('mismatch') || text.includes('does not match'))
  ) {
    return {
      success: false,
      message:
        'The installer could not be verified. Windows App Updater will not install an unverified package.',
      requiresAdmin: false,
      requiresManual: true,
    };
  }

  if (
    text.includes('no installed package found') ||
    text.includes('no package found') ||
    text.includes('is not installed') ||
    text.includes('was not found')
  ) {
    return {
      success: false,
      message: 'The application is no longer installed. Refresh the list.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  if (
    text.includes('unable to download') ||
    text.includes('download failed') ||
    text.includes('network') ||
    text.includes('unable to contact') ||
    text.includes('source is unavailable') ||
    text.includes('could not find the source') ||
    text.includes('unable to load source')
  ) {
    return {
      success: false,
      message: 'The update could not be downloaded. Check the network connection and try again.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  if (
    text.includes('requires user interaction') ||
    text.includes('interactive installation') ||
    text.includes('blocked by policy') ||
    text.includes('was blocked')
  ) {
    return {
      success: false,
      message: 'This installer cannot run unattended. Update it manually.',
      requiresAdmin: false,
      requiresManual: true,
    };
  }

  if (
    text.includes('application is still running') ||
    text.includes('close the application') ||
    text.includes('being used by another process') ||
    text.includes('0x80070020') ||
    text.includes('sharing violation')
  ) {
    return {
      success: false,
      message:
        'The files of the application are in use. Close the application (and any running installer) and try again.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  if (text.includes('a reboot is required') || text.includes('restart your computer')) {
    return {
      success: true,
      message: 'Updated successfully. Restart Windows to finish.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  if (exitCode === 0) {
    return {
      success: true,
      message: 'Finished.',
      requiresAdmin: false,
      requiresManual: false,
    };
  }

  return {
    success: false,
    message: reason
      ? `The update failed: ${reason}`
      : 'The update failed. Run the package manager manually for more details.',
    requiresAdmin: false,
    requiresManual: false,
  };
}

/**
 * Parse a percentage that a package manager printed.
 *
 * Chocolatey reports `Progress: Downloading <package> <version>... 45%`.
 */
export function parseReportedPercent(line: string): number | null {
  const match = /(\d{1,3})\s*%\s*$/.exec(line.trim());
  if (!match?.[1]) return null;
  const percent = Number.parseInt(match[1], 10);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return percent;
}

/**
 * Parse the size that Chocolatey reports when a payload download finished.
 *
 * `Download of jq.exe (1011 KB) completed.`
 */
export function parseReportedSize(line: string): number | null {
  const match = /\(\s*(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|B)\s*\)/i.exec(line);
  if (!match?.[1] || !match[2]) return null;

  const value = Number.parseFloat(match[1].replace(',', '.'));
  if (!Number.isFinite(value)) return null;

  const units: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
  const factor = units[match[2].toUpperCase()] ?? 1;
  return Math.round(value * factor);
}

/**
 * Tracks the running operations and performs the actual package manager calls.
 */
export class UpdateEngine {
  private readonly onProgress?: (progress: UpdateProgress) => void;
  private readonly isElevated: () => boolean | Promise<boolean>;
  private readonly getSize: (
    manager: PackageManager,
    packageId: string,
    version?: string,
  ) => number | null;
  private readonly resolveSize: (
    manager: PackageManager,
    packageId: string,
    version?: string,
  ) => Promise<number | null>;

  /** Keys of the packages that are currently being updated. */
  private readonly activePackages = new Set<string>();

  /** Set while a batch update is running. */
  private batchRunning = false;

  /** Set when the running batch was cancelled by the user. */
  private batchCancelled = false;

  private currentController: AbortController | null = null;

  constructor(options: UpdateEngineOptions = {}) {
    this.onProgress = options.onProgress;
    this.isElevated = options.isElevated ?? (() => true);
    this.getSize = options.getSize ?? (() => null);
    this.resolveSize = options.resolveSize ?? (async () => null);
  }

  /** True when any update operation is in progress. */
  get isBusy(): boolean {
    return this.batchRunning || this.activePackages.size > 0;
  }

  /** True when the given package is currently being updated. */
  isUpdating(manager: PackageManager, packageId: string): boolean {
    return this.activePackages.has(this.key(manager, packageId));
  }

  private key(manager: PackageManager, packageId: string): string {
    return `${manager}:${packageId.toLowerCase()}`;
  }

  private emit(progress: UpdateProgress): void {
    this.onProgress?.(progress);
  }

  /**
   * Cancel the operation that is currently running.
   *
   * When a batch is running the whole batch is stopped, not only the package
   * that happens to be running at the moment.
   */
  cancel(): void {
    this.batchCancelled = true;
    this.currentController?.abort();
  }

  /**
   * Update a single package.
   */
  async updateOne(request: UpdateRequest): Promise<UpdateOutcome> {
    const packageId = this.validatePackageId(request);
    if (packageId === null) {
      return {
        packageId: request.packageId,
        name: request.name,
        manager: request.manager,
        success: false,
        message: 'The package identifier is not valid.',
        requiresAdmin: false,
      };
    }

    const key = this.key(request.manager, packageId);

    if (this.activePackages.has(key)) {
      return {
        packageId,
        name: request.name,
        manager: request.manager,
        success: false,
        message: 'This update is already running.',
        requiresAdmin: false,
      };
    }

    // A single update must not start while a batch is running.
    if (this.batchRunning) {
      return {
        packageId,
        name: request.name,
        manager: request.manager,
        success: false,
        message: 'Another update is running. Wait for it to finish.',
        requiresAdmin: false,
      };
    }

    return this.performUpdate(request, packageId);
  }

  /**
   * Check that the package identifier is well formed.
   *
   * The identifier is validated again by the package manager wrapper; this
   * check makes sure a malformed id never reaches a command line.
   */
  private validatePackageId(request: UpdateRequest): string | null {
    try {
      return assertPackageId(request.packageId);
    } catch {
      return null;
    }
  }

  /**
   * Perform the update of a package.
   *
   * The guard checks live in `updateOne`; this method does the actual work and
   * is also used by the batch update, which must not be blocked by the batch
   * flag it sets itself.
   */
  private async performUpdate(
    request: UpdateRequest,
    packageId: string,
  ): Promise<UpdateOutcome> {
    const manager = request.manager;
    const key = this.key(manager, packageId);

    // Chocolatey installs machine wide. Without administrator rights it would
    // first ask whether it should continue anyway and then fail with an
    // access error, so the check happens up front.
    //
    // The packaged application always runs elevated, so this only happens when
    // the unpacked build or the development build is used.
    if (manager === 'chocolatey' && !(await this.isElevated())) {
      const message =
        'This update needs administrator rights. Start Windows App Updater as administrator and try again.';
      this.emit({ packageId, name: request.name, manager, state: 'failed', message });
      return {
        packageId,
        name: request.name,
        manager,
        success: false,
        message,
        requiresAdmin: true,
      };
    }

    this.activePackages.add(key);
    const controller = new AbortController();
    this.currentController = controller;

    this.emit({
      packageId,
      name: request.name,
      manager,
      state: 'updating',
      message: 'Starting…',
    });

    // The size of the download makes the progress bar possible, so it is
    // resolved before the update starts if it is not known yet.
    let totalBytes = this.getSize(manager, packageId, request.availableVersion);
    if (totalBytes === null) {
      totalBytes = await this.resolveSize(manager, packageId, request.availableVersion);
    }

    try {
      const result = await this.runManager(manager, request, controller, totalBytes);
      const output = `${result.stdout}\n${result.stderr}`;

      if (result.cancelled) {
        this.emit({ packageId, name: request.name, manager, state: 'skipped', message: 'Cancelled.' });
        return {
          packageId,
          name: request.name,
          manager,
          success: false,
          message: 'Cancelled.',
          requiresAdmin: false,
        };
      }

      let classification = classifyResult(output, result.exitCode, result.timedOut, manager);

      // WinGet can report success for a staged MSIX whose registration then
      // fails because the app is still running; the error ends up only in
      // its diagnostic log, not on the console, and the exit code stays 0.
      // Never trust that alone: confirm the installed version changed.
      if (classification.success && manager === 'winget') {
        const verified = await this.verifyWingetInstalled(request);
        if (verified === false) {
          classification = {
            success: false,
            message:
              'The app is still running, so the new version could not be registered. Close it and try again.',
            requiresAdmin: false,
            requiresManual: false,
          };
        }
      }

      const state: UpdateState = classification.success
        ? 'updated'
        : classification.requiresManual
          ? 'manual'
          : 'failed';

      this.emit({
        packageId,
        name: request.name,
        manager,
        state,
        message: classification.message,
        // The download polling stops when the manager exits, so its last
        // reported percent can lag the finished download. A successful
        // update has by definition downloaded everything.
        percent: classification.success ? 100 : undefined,
        totalBytes: totalBytes ?? undefined,
      });

      return {
        packageId,
        name: request.name,
        manager,
        success: classification.success,
        message: classification.message,
        requiresAdmin: classification.requiresAdmin,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The update failed.';
      this.emit({ packageId, name: request.name, manager, state: 'failed', message });
      return {
        packageId,
        name: request.name,
        manager,
        success: false,
        message,
        requiresAdmin: false,
      };
    } finally {
      this.activePackages.delete(key);
      if (this.currentController === controller) this.currentController = null;
    }
  }

  /**
   * Whether WinGet now reports the expected version as installed.
   * Returns `null` when the check is inconclusive (no expected version, or
   * the query fails), in which case the original result stands.
   */
  private async verifyWingetInstalled(request: UpdateRequest): Promise<boolean | null> {
    if (!request.availableVersion) return null;
    try {
      const result = await runWinget({
        args: ['list', '--id', request.packageId, '--exact', '--accept-source-agreements'],
        timeoutMs: 120_000,
      });
      const records = toRecords(parseWingetTable(result.stdout));
      const record = records.find(
        (entry) => (entry.Id ?? '').trim().toLowerCase() === request.packageId.toLowerCase(),
      );
      if (!record) return null;
      const installed = normaliseVersion((record.Version ?? '').trim()).version;
      const expected = normaliseVersion(request.availableVersion).version;
      return installed.toLowerCase() === expected.toLowerCase();
    } catch {
      return null;
    }
  }

  /**
   * Run the package manager that owns the package.
   */
  private async runManager(
    manager: PackageManager,
    request: UpdateRequest,
    controller: AbortController,
    totalBytes: number | null,
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; cancelled: boolean }> {
    // The download progress is measured from the files that the manager
    // writes, because none of them reports a percentage to a pipe.
    const watcher = new DownloadWatcher({
      directories: downloadDirectories(manager, request.packageId, request.availableVersion),
      totalBytes,
      onProgress: (info) => {
        const percent = info.percent === null ? '' : `${info.percent}%`;
        const remaining = info.remainingBytes === null ? '' : ` · ${formatBytes(info.remainingBytes)} left`;
        this.emit({
          packageId: request.packageId,
          name: request.name,
          manager,
          state: 'updating',
          message: `Downloading${percent ? ` ${percent}` : ''}${remaining}`,
          downloadedBytes: info.downloadedBytes,
          totalBytes: info.totalBytes,
          percent: info.percent ?? undefined,
          remainingBytes: info.remainingBytes,
        });
      },
    });

    let reportedPercent: number | null = null;

    const onLine = (line: string): void => {
      // Chocolatey reports its own progress, and it is the only manager that
      // does so when its output is not a console.
      const percent = parseReportedPercent(line);
      if (percent !== null) {
        reportedPercent = percent;
        const remaining =
          totalBytes === null ? null : Math.max(0, totalBytes - Math.round((totalBytes * percent) / 100));
        this.emit({
          packageId: request.packageId,
          name: request.name,
          manager,
          state: 'updating',
          message: `Downloading ${percent}%${remaining === null ? '' : ` · ${formatBytes(remaining)} left`}`,
          percent,
          totalBytes,
          remainingBytes: remaining,
        });
        return;
      }

      // Chocolatey reports the size of a payload once it was downloaded.
      const size = parseReportedSize(line);
      if (size !== null && manager === 'chocolatey') {
        this.emit({
          packageId: request.packageId,
          name: request.name,
          manager,
          state: 'updating',
          message: line,
          totalBytes: size,
        });
      }

      this.emit({
        packageId: request.packageId,
        name: request.name,
        manager,
        state: 'updating',
        message: line,
      });
    };

    watcher.start();

    try {
      if (manager === 'chocolatey') {
        return await upgradeChocoPackage(request.packageId, { onLine, signal: controller.signal });
      }

      if (manager === 'scoop') {
        return await updateScoopPackage(request.packageId, { onLine, signal: controller.signal });
      }

      const args = ['upgrade', '--id', request.packageId, '--exact'];
      try {
        const source = assertSource(request.source);
        if (source === 'winget' || source === 'msstore') {
          args.push('--source', source);
        }
      } catch {
        // Ignore an invalid source and let WinGet pick the matching package.
      }
      args.push('--accept-package-agreements', '--accept-source-agreements', '--silent');

      return await runWinget({
        args,
        timeoutMs: PACKAGE_TIMEOUT_MS,
        signal: controller.signal,
        onLine,
      });
    } finally {
      watcher.stop();
      void reportedPercent;
    }
  }

  /**
   * Update every package in the list, one after the other.
   *
   * The packages are updated sequentially so that a package that needs
   * elevation prompts the user once, and so that the progress stays accurate.
   */
  async updateAll(requests: UpdateRequest[]): Promise<UpdateOutcome[]> {
    if (this.isBusy) {
      return requests.map((request) => ({
        packageId: request.packageId,
        name: request.name,
        manager: request.manager,
        success: false,
        message: 'Another update is running. Wait for it to finish.',
        requiresAdmin: false,
      }));
    }

    this.batchRunning = true;
    this.batchCancelled = false;
    const outcomes: UpdateOutcome[] = [];
    const total = requests.length;

    try {
      for (let index = 0; index < requests.length; index += 1) {
        const request = requests[index];
        if (!request) continue;

        if (this.batchCancelled) {
          this.emit({
            packageId: '',
            state: 'idle',
            message: 'Stopped.',
            overall: total === 0 ? 1 : index / total,
            completed: index,
            total,
          });
          break;
        }

        this.emit({
          packageId: request.packageId,
          name: request.name,
          manager: request.manager,
          state: 'queued',
          message: `Preparing ${index + 1} of ${total}…`,
          overall: total === 0 ? 1 : index / total,
          completed: index,
          total,
        });

        // The batch must not go through `updateOne`, because that method
        // refuses to start while the batch flag is set.
        const packageId = this.validatePackageId(request);
        const outcome =
          packageId === null
            ? {
                packageId: request.packageId,
                name: request.name,
                manager: request.manager,
                success: false,
                message: 'The package identifier is not valid.',
                requiresAdmin: false,
              }
            : await this.performUpdate(request, packageId);

        outcomes.push(outcome);

        this.emit({
          packageId: request.packageId,
          name: request.name,
          manager: request.manager,
          state: outcome.success ? 'updated' : 'failed',
          message: outcome.message,
          percent: outcome.success ? 100 : undefined,
          overall: total === 0 ? 1 : (index + 1) / total,
          completed: index + 1,
          total,
        });

        if (!outcome.success && outcome.requiresAdmin) {
          // The package needs administrator rights. The batch continues with
          // the remaining packages, because a single one that cannot be
          // installed must not hold up all the others.
          this.emit({
            packageId: '',
            state: 'idle',
            message: `${request.name} needs administrator rights. Start Windows App Updater as administrator to update it.`,
            overall: total === 0 ? 1 : (index + 1) / total,
            completed: index + 1,
            total,
          });
        }
      }
    } finally {
      this.batchRunning = false;
      this.batchCancelled = false;
    }

    return outcomes;
  }
}
