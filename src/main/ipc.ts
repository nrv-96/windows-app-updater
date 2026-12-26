/**
 * IPC bridge between the renderer and the main process.
 *
 * The renderer is treated as untrusted: every payload that arrives over IPC
 * is validated again in the main process before it is used.
 */

import { BrowserWindow, app, ipcMain, shell } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discoverApplications } from '../services/packages';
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
  openLog: 'updater:open-log',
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

function newestLogFile(dir: string): string | null {
  try {
    const files = readdirSync(dir)
      .filter((name) => /\.log$/i.test(name))
      .map((name) => join(dir, name))
      .filter((path) => {
        try {
          return statSync(path).isFile();
        } catch {
          return false;
        }
      });
    if (files.length === 0) return null;
    return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * The file or folder Explorer should open for a manager's logs: Chocolatey's
 * own log file, WinGet's newest diagnostic log, or the Scoop app folder
 * (Scoop writes no log file of its own).
 */
function resolveManagerLogTarget(manager: PackageManager, packageId: string): string | null {
  if (manager === 'chocolatey') {
    const logsDir = join(process.env.ProgramData ?? 'C:\\ProgramData', 'chocolatey', 'logs');
    const file = join(logsDir, 'chocolatey.log');
    if (existsSync(file)) return file;
    if (existsSync(logsDir)) return logsDir;
    return join(process.env.ProgramData ?? 'C:\\ProgramData', 'chocolatey');
  }

  if (manager === 'winget') {
    const packagesDir = join(process.env.LOCALAPPDATA ?? '', 'Packages');
    try {
      const candidates = readdirSync(packagesDir)
        .filter((name) => name.startsWith('Microsoft.DesktopAppInstaller_'))
        .map((name) => join(packagesDir, name, 'LocalState', 'DiagOutputDir'))
        .filter((dir) => existsSync(dir));
      for (const dir of candidates) {
        const newest = newestLogFile(dir);
        if (newest) return newest;
      }
      return candidates[0] ?? packagesDir;
    } catch {
      return packagesDir || null;
    }
  }

  const scoopApps = join(process.env.USERPROFILE ?? '', 'scoop', 'apps');
  const appDir = join(scoopApps, packageId);
  if (existsSync(appDir)) return appDir;
  return scoopApps || null;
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

  ipcMain.handle(CHANNELS.openLog, async (_event, payload: unknown): Promise<void> => {
    const body =
      typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : null;
    const manager = body?.manager;
    const packageId = body?.packageId;
    if (
      (manager !== 'winget' && manager !== 'chocolatey' && manager !== 'scoop') ||
      typeof packageId !== 'string' ||
      !packageId ||
      /[/\\]|\.\./.test(packageId)
    ) {
      return;
    }

    const target = resolveManagerLogTarget(manager, packageId);
    if (!target) return;
    try {
      if (existsSync(target) && statSync(target).isFile()) {
        await shell.showItemInFolder(target);
      } else {
        await shell.openPath(target);
      }
    } catch {
      // Explorer is unavailable; there is nothing else useful to do.
    }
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
