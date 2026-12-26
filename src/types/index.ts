/**
 * Shared type definitions for Windows App Updater.
 *
 * Everything that crosses the IPC boundary (main <-> preload <-> renderer)
 * is described here so the three processes always agree on the contract.
 */

/**
 * The package managers the application can work with.
 *
 * WinGet is the primary engine; Chocolatey and Scoop are used for the
 * packages they own.
 */
export type PackageManager = 'winget' | 'chocolatey' | 'scoop';

/** Coarse classification of where an installed package was found. */
export type PackageSourceKind = 'winget' | 'msstore' | 'msix' | 'arp' | 'unknown';

/** Lifecycle of a single package inside the update engine. */
export type UpdateState =
  | 'idle'
  | 'queued'
  | 'updating'
  | 'updated'
  | 'failed'
  | 'skipped'
  | 'manual';

/** An application discovered on the machine. */
export interface InstalledApplication {
  /** The package manager that owns this package. */
  manager: PackageManager;
  /** Display name reported by the package source. */
  name: string;
  /**
   * Package identifier usable with the owning manager, for example
   * `Google.Chrome` for WinGet or `googlechrome` for Chocolatey.
   */
  packageId: string;
  /** Version currently installed on the machine. */
  installedVersion: string;
  /**
   * False when the manager reported that an update exists but could not
   * determine the installed version.
   */
  installedVersionKnown: boolean;
  /** Publisher resolved from the Windows uninstall registry, when available. */
  publisher?: string;
  /** Human readable installation source (for example `WinGet`, `Chocolatey`). */
  installSource?: string;
  /** Coarse classification of the origin of the package. */
  sourceKind: PackageSourceKind;
  /**
   * True when the package cannot be driven through its package manager (for
   * example an ARP-only entry with no manifest), so it has to be updated
   * manually.
   */
  requiresManualUpdate: boolean;
  /** Other managers that also know this package. */
  alsoManagedBy?: PackageManager[];
}

/** An installed application that has a newer version available. */
export interface UpdatableApplication extends InstalledApplication {
  /** Version that is available in the package source. */
  availableVersion: string;
  /**
   * Download size of the new version in bytes, when it could be resolved.
   */
  updateSizeBytes?: number;
  /** Download progress in percent (0..100), while the update is running. */
  downloadPercent?: number;
  /** Current state of this package in the update engine. */
  state: UpdateState;
  /** Short human readable status/detail for the row. */
  message?: string;
}

/** Result of a single update check. */
export interface UpdateCheckResult {
  /** Only packages that actually have an update available. */
  applications: UpdatableApplication[];
  /** ISO-8601 timestamp of when the check completed. */
  checkedAt: string;
  /** Duration of the check in milliseconds. */
  durationMs: number;
  /** Non-fatal problems encountered while checking (e.g. a source was down). */
  warnings: string[];
  /** Total number of installed packages that were inspected. */
  installedCount: number;
  /** The package managers that were found on this machine. */
  managers: ManagerInfo[];
  /** Download sizes that are already known, so they show up right away. */
  knownSizes?: Array<{ manager: PackageManager; packageId: string; bytes: number }>;
}

/** Information about one package manager. */
export interface ManagerInfo {
  id: PackageManager;
  /** True when the manager is installed on this machine. */
  available: boolean;
  /** Version of the manager, when it could be read. */
  version: string | null;
  /** Path of the executable that was used. */
  path: string | null;
  /** True when updating through this manager needs administrator rights. */
  requiresAdmin: boolean;
}

/** Progress notification emitted while updates run. */
export interface UpdateProgress {
  /** Package the event refers to, or empty string for batch-level events. */
  packageId: string;
  /** Name of the package, for display in aggregate progress messages. */
  name?: string;
  /** The package manager that is doing the work. */
  manager?: PackageManager;
  /** New state for the package. */
  state: UpdateState;
  /** Detail line, e.g. the tail of the manager output. */
  message?: string;
  /** 0..1 progress across the whole batch. */
  overall?: number;
  /** Number of packages finished so far. */
  completed?: number;
  /** Total number of packages in the batch. */
  total?: number;
  /** Bytes that have been downloaded so far. */
  downloadedBytes?: number;
  /** Total size of the download, when it is known. */
  totalBytes?: number | null;
  /** Download progress in percent (0..100). */
  percent?: number;
  /** Bytes that are still missing, when the total size is known. */
  remainingBytes?: number | null;
}

/** Outcome of a single update attempt. */
export interface UpdateOutcome {
  packageId: string;
  name: string;
  manager: PackageManager;
  success: boolean;
  /** Human readable result or error. */
  message: string;
  /** True when the package needs elevation and the attempt was blocked by it. */
  requiresAdmin: boolean;
}

/** Information about the machine, used for diagnostics. */
export interface EnvironmentInfo {
  wingetVersion: string | null;
  wingetPath: string | null;
  isAdmin: boolean;
  osVersion: string;
  /** The package managers that are available on this machine. */
  managers: ManagerInfo[];
}

/** The API surface exposed on `window.updater` by the preload bridge. */
export interface UpdaterApi {
  /** Scan the machine for packages that have updates available. */
  checkForUpdates(): Promise<UpdateCheckResult>;
  /** Update one package. Resolves when the update finished (success or failure). */
  updateApplication(request: UpdateRequestPayload): Promise<UpdateOutcome>;
  /** Update every package that has an update available, one after the other. */
  updateAll(requests: UpdateRequestPayload[]): Promise<UpdateOutcome[]>;
  /**
   * Look up one package by ID across all managers. Used for manually tracked
   * packages that the regular scan does not report.
   */
  lookupApplication(packageId: string): Promise<PackageLookupResult>;
  /** Stop the currently running WinGet operation. */
  cancel(): Promise<void>;
  /** Subscribe to update progress events. Returns an unsubscribe function. */
  onProgress(callback: (progress: UpdateProgress) => void): () => void;
  /** Subscribe to "a check has started" events. Returns an unsubscribe function. */
  onCheckStarted(callback: () => void): () => void;
  /** Subscribe to resolved download sizes. Returns an unsubscribe function. */
  onSizeResolved(callback: (payload: SizeResolvedPayload) => void): () => void;
  /** Read diagnostic information about the machine. */
  getEnvironment(): Promise<EnvironmentInfo>;
}

/** The result of looking up a single package by ID. */
export type PackageLookupResult =
  | { status: 'update'; app: UpdatableApplication }
  | { status: 'up-to-date' }
  | { status: 'not-found' };

/** The payload the renderer sends when it asks for an update. */
export interface UpdateRequestPayload {
  manager: PackageManager;
  packageId: string;
  name: string;
  source?: 'winget' | 'msstore';
  /** The version that will be installed. */
  availableVersion?: string;
}

/** The payload the main process sends when a download size was resolved. */
export interface SizeResolvedPayload {
  manager: PackageManager;
  packageId: string;
  /** Download size in bytes. */
  bytes: number;
}
