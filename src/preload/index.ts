/**
 * Secure preload bridge.
 *
 * Only the functions listed here are exposed to the renderer. The renderer
 * never receives `ipcRenderer` itself, so it cannot call arbitrary channels.
 */

import { contextBridge, ipcRenderer } from 'electron';
import type {
  EnvironmentInfo,
  PackageLookupResult,
  SizeResolvedPayload,
  UpdateCheckResult,
  UpdateOutcome,
  UpdateProgress,
  UpdateRequestPayload,
  UpdaterApi,
} from '../types';

const api: UpdaterApi = {
  checkForUpdates: (): Promise<UpdateCheckResult> =>
    ipcRenderer.invoke('updater:check') as Promise<UpdateCheckResult>,

  updateApplication: (request: UpdateRequestPayload): Promise<UpdateOutcome> =>
    ipcRenderer.invoke('updater:update', request) as Promise<UpdateOutcome>,

  updateAll: (requests: UpdateRequestPayload[]): Promise<UpdateOutcome[]> =>
    ipcRenderer.invoke('updater:update-all', requests) as Promise<UpdateOutcome[]>,

  cancel: (): Promise<void> => ipcRenderer.invoke('updater:cancel') as Promise<void>,

  lookupApplication: (packageId: string): Promise<PackageLookupResult> =>
    ipcRenderer.invoke('updater:lookup', packageId) as Promise<PackageLookupResult>,

  onProgress: (callback: (progress: UpdateProgress) => void): (() => void) => {
    const listener = (_event: unknown, progress: UpdateProgress): void => callback(progress);
    ipcRenderer.on('updater:progress', listener);
    return () => {
      ipcRenderer.removeListener('updater:progress', listener);
    };
  },

  onCheckStarted: (callback: () => void): (() => void) => {
    const listener = (): void => callback();
    ipcRenderer.on('updater:check-started', listener);
    return () => {
      ipcRenderer.removeListener('updater:check-started', listener);
    };
  },

  onSizeResolved: (callback: (payload: SizeResolvedPayload) => void): (() => void) => {
    const listener = (_event: unknown, payload: SizeResolvedPayload): void => callback(payload);
    ipcRenderer.on('updater:size', listener);
    return () => {
      ipcRenderer.removeListener('updater:size', listener);
    };
  },

  getEnvironment: (): Promise<EnvironmentInfo> =>
    ipcRenderer.invoke('updater:environment') as Promise<EnvironmentInfo>,
};

contextBridge.exposeInMainWorld('updater', api);
