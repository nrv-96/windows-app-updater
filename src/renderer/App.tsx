import { useCallback, useEffect, useRef, useState } from 'react';
import { Header } from './components/Header';
import { AppTable } from './components/AppTable';
import { Footer } from './components/Footer';
import type {
  UpdatableApplication,
  UpdateProgress,
  UpdateRequestPayload,
} from '../types';

const LAST_CHECKED_KEY = 'windows-app-updater:last-checked';

interface BatchProgress {
  completed: number;
  total: number;
  overall: number;
}

function readStoredTimestamp(): string | null {
  try {
    return window.localStorage.getItem(LAST_CHECKED_KEY);
  } catch {
    return null;
  }
}

function storeTimestamp(value: string): void {
  try {
    window.localStorage.setItem(LAST_CHECKED_KEY, value);
  } catch {
    // Storage is optional; ignore failures.
  }
}

/**
 * Map a discovered application onto the payload that the main process needs
 * to perform the update.
 */
function toRequest(app: UpdatableApplication): UpdateRequestPayload {
  const source =
    app.manager === 'winget'
      ? app.sourceKind === 'msstore'
        ? 'msstore'
        : 'winget'
      : undefined;

  return {
    manager: app.manager,
    packageId: app.packageId,
    name: app.name,
    source,
    availableVersion: app.availableVersion,
  };
}

export function App() {
  const [apps, setApps] = useState<UpdatableApplication[]>([]);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastChecked, setLastChecked] = useState<string | null>(readStoredTimestamp);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<BatchProgress | null>(null);
  const [installedCount, setInstalledCount] = useState(0);
  const [hasChecked, setHasChecked] = useState(false);

  const mounted = useRef(true);
  const autoCheckStarted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const check = useCallback(async () => {
    if (checking || busy) return;
    setChecking(true);
    setError(null);
    try {
      const result = await window.updater.checkForUpdates();
      if (!mounted.current) return;

      // The sizes that are already known are applied right away, the rest is
      // filled in while the background resolution is running.
      const knownSizes = new Map<string, number>();
      for (const entry of result.knownSizes ?? []) {
        knownSizes.set(`${entry.manager}:${entry.packageId}`, entry.bytes);
      }

      setApps(
        result.applications.map((application) => {
          const known = knownSizes.get(
            `${application.manager}:${application.packageId}`,
          );
          return known ? { ...application, updateSizeBytes: known } : application;
        }),
      );
      setWarnings(result.warnings);
      setInstalledCount(result.installedCount);
      setLastChecked(result.checkedAt);
      setHasChecked(true);
      storeTimestamp(result.checkedAt);

      // The scan is finished, the diagnostics are read in the background.
      setChecking(false);
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : 'The update check failed.');
      setHasChecked(true);
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, [busy, checking]);

  // Check for updates as soon as the window opens. The guard keeps React's
  // development mode double effect from triggering two scans.
  useEffect(() => {
    if (autoCheckStarted.current) return;
    autoCheckStarted.current = true;
    void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to progress events coming from the update engine.
  useEffect(() => {
    const unsubscribeProgress = window.updater.onProgress((event: UpdateProgress) => {
      if (!mounted.current) return;

      if (event.total !== undefined && event.overall !== undefined) {
        setProgress({
          completed: event.completed ?? 0,
          total: event.total,
          overall: event.overall,
        });
      }

      if (!event.packageId) return;

      setApps((current) =>
        current.map((app) =>
          app.packageId === event.packageId && app.manager === (event.manager ?? app.manager)
            ? {
                ...app,
                state: event.state,
                message: event.message,
                // A line without a percentage must not clear the progress.
                downloadPercent: event.percent ?? app.downloadPercent,
                updateSizeBytes: event.totalBytes ?? app.updateSizeBytes,
              }
            : app,
        ),
      );
    });

    const unsubscribeSize = window.updater.onSizeResolved((payload) => {
      if (!mounted.current) return;
      setApps((current) =>
        current.map((app) =>
          app.packageId === payload.packageId && app.manager === payload.manager
            ? { ...app, updateSizeBytes: payload.bytes }
            : app,
        ),
      );
    });

    const unsubscribeCheck = window.updater.onCheckStarted(() => {
      if (mounted.current) setChecking(true);
    });

    return () => {
      unsubscribeProgress();
      unsubscribeSize();
      unsubscribeCheck();
    };
  }, []);

  const updateOne = useCallback(
    async (app: UpdatableApplication) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      setApps((current) =>
        current.map((entry) =>
          entry.packageId === app.packageId && entry.manager === app.manager
            ? { ...entry, state: 'updating', message: 'Starting…' }
            : entry,
        ),
      );

      try {
        const outcome = await window.updater.updateApplication(toRequest(app));
        if (!mounted.current) return;

        setApps((current) =>
          current.map((entry) => {
            if (entry.packageId !== app.packageId || entry.manager !== app.manager) return entry;
            if (outcome.success) {
              return { ...entry, state: 'updated', message: outcome.message };
            }
            return { ...entry, state: 'failed', message: outcome.message };
          }),
        );

        if (outcome.success) {
          // The application is up to date now, so it no longer belongs in the list.
          setApps((current) =>
            current.filter((entry) => !(entry.packageId === app.packageId && entry.manager === app.manager)),
          );
        }
      } catch (cause) {
        if (!mounted.current) return;
        const message = cause instanceof Error ? cause.message : 'The update failed.';
        setError(message);
        setApps((current) =>
          current.map((entry) =>
            entry.packageId === app.packageId && entry.manager === app.manager
              ? { ...entry, state: 'failed', message }
              : entry,
          ),
        );
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [busy],
  );

  const updateAll = useCallback(async () => {
    if (busy || apps.length === 0) return;
    setBusy(true);
    setError(null);
    setProgress({ completed: 0, total: apps.length, overall: 0 });

    try {
      const outcomes = await window.updater.updateAll(apps.map(toRequest));
      if (!mounted.current) return;

      const succeeded = new Set(
        outcomes
          .filter((outcome) => outcome.success)
          .map((outcome) => `${outcome.manager}:${outcome.packageId}`),
      );

      setApps((current) =>
        current
          .filter((entry) => !succeeded.has(`${entry.manager}:${entry.packageId}`))
          .map((entry) => {
            const outcome = outcomes.find(
              (item) => item.packageId === entry.packageId && item.manager === entry.manager,
            );
            if (!outcome || outcome.success) return entry;
            // A cancelled package is not a failure.
            const cancelled = outcome.message.toLowerCase().startsWith('cancelled');
            return {
              ...entry,
              state: cancelled ? 'skipped' : 'failed',
              message: outcome.message,
            };
          }),
      );
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : 'The updates failed.');
    } finally {
      if (mounted.current) {
        setBusy(false);
        setProgress(null);
      }
    }
  }, [apps, busy]);

  const cancel = useCallback(async () => {
    await window.updater.cancel();
  }, []);

  const pending = apps.filter((app) => app.state !== 'updated');

  return (
    <div className="app">
      <Header
        lastChecked={lastChecked}
        checking={checking}
        disabled={busy}
        onCheck={() => void check()}
      />

      <main className="content">
        {error ? <div className="banner banner-error">{error}</div> : null}
        {warnings.map((warning) => (
          <div className="banner banner-warning" key={warning}>
            {warning}
          </div>
        ))}

        <AppTable
          apps={apps}
          busy={busy}
          hasChecked={hasChecked}
          checking={checking}
          onUpdate={(app) => void updateOne(app)}
        />
      </main>

      <Footer
        count={pending.length}
        installedCount={installedCount}
        busy={busy}
        progress={progress}
        onUpdateAll={() => void updateAll()}
        onCancel={() => void cancel()}
      />
    </div>
  );
}
