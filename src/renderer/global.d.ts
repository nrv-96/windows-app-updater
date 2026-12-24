import type { UpdaterApi } from '../types';

declare global {
  interface Window {
    /** Exposed by the preload bridge. */
    updater: UpdaterApi;
  }
}

export {};
