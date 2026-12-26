/**
 * IPC bridge between the renderer and the main process.
 *
 * The renderer is treated as untrusted: every payload that arrives over IPC
 * is validated again in the main process before it is used.
 */

import { BrowserWindow, app, ipcMain } from 'electron';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverApplications, lookupApplicationById } from '../services/packages';
import { getWingetVersion, resolveWingetPath } from '../services/winget';
import { getChocoVersion, resolveChocoPath } from '../services/chocolatey';
import { getScoopVersion, resolveScoopScript } from '../services/scoop';
import {
  cacheSize,
  exportSizeCache,
  getCachedSize,
  importSizeCache,
  resolveSizeFor,
  resolveSizes,
  type SizeCacheEntry,
} from '../services/size';
import { UpdateEngine, type UpdateRequest } from '../services/updater';
import type {
  EnvironmentInfo,
  ManagerInfo,
  PackageLookupResult,
  PackageManager,
  UpdateCheckResult,
  UpdateOutcome,
  UpdateProgress,
} from '../types';

const CHANNELS = {
  check: 'updater:check',
  update: 'updater:update',
  updateAll: 'updater:update-all',
  cancel: 'updater:cancel',
  environment: 'updater:environment',
  progress: 'updater:progress',
  checkStarted: 'updater:check-started',
  size: 'updater:size',
  lookup: 'updater:lookup',
} as const;

const MANAGERS: PackageManager[] = ['winget', 'chocolatey', 'scoop'];

let engine: UpdateEngine | null = null;
let getWindow: () => BrowserWindow | null = () => null;
let lastManagers: ManagerInfo[] = [];
let sizeCacheTimer: NodeJS.Timeout | null = null;

/**
 * The file the resolved download sizes are stored in.
 */
function sizeCacheFile(): string {
  return join(app.getPath('userData'), 'update-sizes.json');
}

/**
 * Restore the download sizes that were resolved earlier, so that they do not
 * have to be looked up again on every start.
 */
function loadSizeCache(): void {
  try {
    const raw = readFileSync(sizeCacheFile(), 'utf8');
    const parsed = JSON.parse(raw) as SizeCacheEntry[];
    if (Array.isArray(parsed)) importSizeCache(parsed);
  } catch {
    // No cache yet, or it cannot be read. The sizes are resolved again.
  }
}

/**
 * Store the download sizes, a short while after the last one was resolved.
 */
function scheduleSizeCacheSave(): void {
  if (sizeCacheTimer) clearTimeout(sizeCacheTimer);
  sizeCacheTimer = setTimeout(() => {
    sizeCacheTimer = null;
    try {
      writeFileSync(sizeCacheFile(), JSON.stringify(exportSizeCache()), 'utf8');
    } catch {
      // The cache is an optimisation, a failure to write it is not an error.
    }
  }, 2000);
}

function broadcast(channel: string, payload: unknown): void {
  const window = getWindow();
  if (!window || window.isDestroyed()) return;
  window.webContents.send(channel, payload);
}

/**
 * Validate an update request coming from the renderer.
 */
function parseUpdateRequest(value: unknown): UpdateRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;

  const packageId = candidate.packageId;
  const name = candidate.name;
  if (typeof packageId !== 'string' || typeof name !== 'string') return null;

  const manager = candidate.manager;
  if (typeof manager !== 'string' || !MANAGERS.includes(manager as PackageManager)) return null;

  const source =
    candidate.source === 'winget' || candidate.source === 'msstore' ? candidate.source : undefined;

  const availableVersion =
    typeof candidate.availableVersion === 'string' ? candidate.availableVersion : undefined;

  return { manager: manager as PackageManager, packageId, name, source, availableVersion };
}

/**
 * Whether the application runs with administrator rights.
 *
 * The token is read with `whoami /groups`, which is a local operation and
 * therefore fast. The check runs asynchronously, because a synchronous call
 * would block the event loop of the main process and freeze the interface.
 *
 * The packaged application always runs elevated, so this only matters when
 * the unpacked build or the development build is started.
 */
function isElevatedAsync(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('whoami', ['/groups'], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) {
        resolve(false);
        return;
      }
      // S-1-16-12288 is the high integrity level, S-1-16-16384 the system level.
      resolve(/S-1-16-(12288|16384)/i.test(String(stdout)));
    });
  });
}

let elevatedCache: boolean | null = null;

/** Whether the application runs with administrator rights. */
async function isAdmin(): Promise<boolean> {
  if (elevatedCache === null) {
    elevatedCache = await isElevatedAsync();
  }
  return elevatedCache;
}

export function registerIpcHandlers(windowProvider: () => BrowserWindow | null): void {
  getWindow = windowProvider;
  loadSizeCache();

  engine = new UpdateEngine({
    onProgress: (progress: UpdateProgress) => {
      // A size that a manager reports during the download is worth keeping,
      // for Chocolatey it is the only way to learn it.
      if (progress.totalBytes && progress.manager && progress.packageId) {
        cacheSize(progress.manager, progress.packageId, progress.totalBytes);
        scheduleSizeCacheSave();
      }
      broadcast(CHANNELS.progress, progress);
    },
    isElevated: () => isAdmin(),
    getSize: (manager, packageId, version) => getCachedSize(manager, packageId, version),
    resolveSize: (manager, packageId, version) => resolveSizeFor(manager, packageId, version),
  });

  ipcMain.handle(CHANNELS.check, async (): Promise<UpdateCheckResult> => {
    const startedAt = Date.now();
    broadcast(CHANNELS.checkStarted, null);

    try {
      const result = await discoverApplications();
      lastManagers = result.managers;

      // The download sizes are resolved in the background, so the list is
      // shown immediately and the sizes fill in as they arrive.
      void resolveSizes(
        result.updates.map((application) => ({
          manager: application.manager,
          packageId: application.packageId,
          version: application.availableVersion,
        })),
        (manager, packageId, bytes) => {
          broadcast(CHANNELS.size, { manager, packageId, bytes });
        },
      ).then(scheduleSizeCacheSave);

      return {
        applications: result.updates,
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        warnings: result.warnings,
        installedCount: result.installed.length,
        managers: result.managers,
        knownSizes: result.updates
          .map((application) => {
            const bytes = getCachedSize(
              application.manager,
              application.packageId,
              application.availableVersion,
            );
            return bytes
              ? {
                  manager: application.manager,
                  packageId: application.packageId,
                  bytes,
                }
              : undefined;
          })
          .filter((entry): entry is { manager: PackageManager; packageId: string; bytes: number } =>
            entry !== undefined,
          ),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The update check failed.';
      return {
        applications: [],
        checkedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        warnings: [message],
        installedCount: 0,
        managers: lastManagers,
      };
    }
  });

  ipcMain.handle(CHANNELS.lookup, async (_event, payload: unknown): Promise<PackageLookupResult> => {
    if (typeof payload !== 'string' || !payload.trim()) {
      return { status: 'not-found' };
    }

    let result: PackageLookupResult;
    try {
      result = await lookupApplicationById(payload);
    } catch {
      return { status: 'not-found' };
    }

    if (result.status === 'update') {
      const app = result.app;
      // Resolve the size in the background, like the regular scan does.
      void resolveSizes(
        [{ manager: app.manager, packageId: app.packageId, version: app.availableVersion }],
        (manager, packageId, bytes) => {
          broadcast(CHANNELS.size, { manager, packageId, bytes });
        },
      ).then(scheduleSizeCacheSave);
    }

    return result;
  });

  ipcMain.handle(CHANNELS.update, async (_event, payload: unknown): Promise<UpdateOutcome> => {
    const request = parseUpdateRequest(payload);
    if (!request || !engine) {
      return {
        packageId:
          typeof payload === 'object' && payload !== null
            ? String((payload as Record<string, unknown>).packageId ?? '')
            : '',
        name: 'Unknown application',
        manager: 'winget',
        success: false,
        message: 'The update request was not valid.',
        requiresAdmin: false,
      };
    }
    return engine.updateOne(request);
  });

  ipcMain.handle(CHANNELS.updateAll, async (_event, payload: unknown): Promise<UpdateOutcome[]> => {
    if (!engine) return [];
    const list = Array.isArray(payload) ? payload : [];
    const requests = list
      .map((entry) => parseUpdateRequest(entry))
      .filter((entry): entry is UpdateRequest => entry !== null);
    return engine.updateAll(requests);
  });

  ipcMain.handle(CHANNELS.cancel, async (): Promise<void> => {
    engine?.cancel();
  });

  ipcMain.handle(CHANNELS.environment, async (): Promise<EnvironmentInfo> => {
    const managers: ManagerInfo[] =
      lastManagers.length > 0
        ? lastManagers
        : [
            {
              id: 'winget',
              available: false,
              version: await getWingetVersion(),
              path: resolveWingetPath(),
              requiresAdmin: false,
            },
            {
              id: 'chocolatey',
              available: false,
              version: await getChocoVersion(),
              path: await resolveChocoPath(),
              requiresAdmin: true,
            },
            {
              id: 'scoop',
              available: false,
              version: await getScoopVersion(),
              path: resolveScoopScript(),
              requiresAdmin: false,
            },
          ];

    return {
      wingetVersion: await getWingetVersion(),
      wingetPath: resolveWingetPath(),
      isAdmin: await isAdmin(),
      osVersion: `${process.platform} ${process.arch}`,
      managers,
    };
  });
}

export function disposeIpcHandlers(): void {
  for (const channel of Object.values(CHANNELS)) {
    ipcMain.removeHandler(channel);
    ipcMain.removeAllListeners(channel);
  }
  engine = null;
}
