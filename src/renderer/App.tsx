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
const TRACKED_IDS_KEY = 'windows-app-updater:tracked-ids';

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

/** Package IDs the user added manually to keep an eye on. */
function readStoredTrackedIds(): string[] {
  try {
    const raw = window.localStorage.getItem(TRACKED_IDS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

function storeTrackedIds(ids: string[]): void {
  try {
    window.localStorage.setItem(TRACKED_IDS_KEY, JSON.stringify(ids));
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

/** Size quick-select limits, in bytes (matching the binary MB shown in the table). */
const SIZE_50_MB = 50 * 1024 * 1024;
const SIZE_100_MB = 100 * 1024 * 1024;
const SIZE_500_MB = 500 * 1024 * 1024;
const SIZE_1_GB = 1024 * 1024 * 1024;

type SizeCheckboxKey = 'within50Mb' | 'within100Mb' | 'within500Mb' | 'within1Gb';

function appKey(app: UpdatableApplication): string {
  return `${app.manager}:${app.packageId}`;
}

/** Apps that cannot be driven through a package manager are never selectable. */
function isManualOnly(app: UpdatableApplication): boolean {
  return app.requiresManualUpdate || app.state === 'manual';
}

function hasKnownSizeWithin(app: UpdatableApplication, limitBytes: number): boolean {
  return app.updateSizeBytes != null && app.updateSizeBytes <= limitBytes;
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
  const [trackedIds, setTrackedIds] = useState<string[]>(readStoredTrackedIds);
  const [searchQuery, setSearchQuery] = useState('');
  const [addId, setAddId] = useState('');
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Multi-selection: row ticks made by hand, ticks applied by the size
  // quick-select, and apps the user unticked again while they qualified.
  const [within50Mb, setWithin50Mb] = useState(false);
  const [within100Mb, setWithin100Mb] = useState(false);
  const [within500Mb, setWithin500Mb] = useState(false);
  const [within1Gb, setWithin1Gb] = useState(false);
  const [selectedManually, setSelectedManually] = useState<ReadonlySet<string>>(new Set());
  const [selectedBySize, setSelectedBySize] = useState<ReadonlySet<string>>(new Set());
  const [sizeExcluded, setSizeExcluded] = useState<ReadonlySet<string>>(new Set());

  // The higher checked limit wins: 1 GB, else 500 MB, else 100 MB, else
  // 50 MB, else no size selection.
  const sizeLimitBytes = within1Gb
    ? SIZE_1_GB
    : within500Mb
      ? SIZE_500_MB
      : within100Mb
        ? SIZE_100_MB
        : within50Mb
          ? SIZE_50_MB
          : null;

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
    setNotice(null);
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
      // A fresh scan starts with no row selected; a still-checked size limit
      // re-applies itself via the size effect below.
      setSelectedManually(new Set());
      setSelectedBySize(new Set());
      setSizeExcluded(new Set());
      setWarnings(result.warnings);
      setInstalledCount(result.installedCount);
      setLastChecked(result.checkedAt);
      setHasChecked(true);
      storeTimestamp(result.checkedAt);

      // Manually tracked packages that the scan did not report are looked
      // up individually, so an update the scan missed still shows up.
      const extras: UpdatableApplication[] = [];
      for (const trackedId of readStoredTrackedIds()) {
        if (
          result.applications.some(
            (application) => application.packageId.toLowerCase() === trackedId.toLowerCase(),
          )
        ) {
          continue;
        }
        try {
          const found = await window.updater.lookupApplication(trackedId);
          if (!mounted.current) return;
          if (
            found.status === 'update' &&
            !extras.some((application) => appKey(application) === appKey(found.app))
          ) {
            extras.push(found.app);
          }
        } catch {
          // Keep the tracked ID; it is retried on the next scan.
        }
      }
      if (extras.length > 0) {
        setApps((current) => [
          ...current,
          ...extras.filter(
            (application) => !current.some((entry) => appKey(entry) === appKey(application)),
          ),
        ]);
      }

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

  // Keep the size-based selection in sync with the active limit. Because this
  // re-runs whenever a background size resolution lands in `apps`, an app
  // whose size resolves late is picked up automatically while a limit box is
  // still checked. Apps the user unticked by hand stay out via `sizeExcluded`.
  useEffect(() => {
    setSelectedManually((prev) => {
      const present = new Set(apps.map(appKey));
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
    setSizeExcluded((prev) => {
      const present = new Set(apps.map(appKey));
      const next = new Set([...prev].filter((id) => present.has(id)));
      return next.size === prev.size ? prev : next;
    });
    setSelectedBySize((prev) => {
      const next = new Set<string>();
      if (sizeLimitBytes !== null) {
        for (const app of apps) {
          const id = appKey(app);
          if (!isManualOnly(app) && hasKnownSizeWithin(app, sizeLimitBytes) && !sizeExcluded.has(id)) {
            next.add(id);
          }
        }
      }
      return next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next;
    });
  }, [apps, sizeLimitBytes, sizeExcluded]);

  const toggleSizeLimit = useCallback(
    (which: SizeCheckboxKey, checked: boolean) => {
      const previousLimit = sizeLimitBytes;
      const setters: Record<SizeCheckboxKey, typeof setWithin50Mb> = {
        within50Mb: setWithin50Mb,
        within100Mb: setWithin100Mb,
        within500Mb: setWithin500Mb,
        within1Gb: setWithin1Gb,
      };
      setters[which](checked);

      const next: Record<SizeCheckboxKey, boolean> = {
        within50Mb: which === 'within50Mb' ? checked : within50Mb,
        within100Mb: which === 'within100Mb' ? checked : within100Mb,
        within500Mb: which === 'within500Mb' ? checked : within500Mb,
        within1Gb: which === 'within1Gb' ? checked : within1Gb,
      };
      const nextLimit = next.within1Gb
        ? SIZE_1_GB
        : next.within500Mb
          ? SIZE_500_MB
          : next.within100Mb
            ? SIZE_100_MB
            : next.within50Mb
              ? SIZE_50_MB
              : null;

      // Widening the limit is a fresh "select everything up to this size"
      // action, so earlier manual unticks no longer apply.
      if (nextLimit !== null && (previousLimit === null || nextLimit > previousLimit)) {
        setSizeExcluded(new Set());
      }
    },
    [sizeLimitBytes, within50Mb, within100Mb, within500Mb, within1Gb],
  );

  const toggleSelected = useCallback(
    (app: UpdatableApplication, checked: boolean) => {
      if (busy) return;
      const id = appKey(app);
      if (checked) {
        setSelectedManually((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
        setSizeExcluded((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      } else {
        setSelectedManually((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        // Remember the untick so the size effect does not re-select this app.
        setSizeExcluded((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      }
    },
    [busy],
  );

  const addById = useCallback(
    async (rawId: string) => {
      const id = rawId.trim();
      if (!id || busy || checking || adding) return;

      setAdding(true);
      setError(null);
      setNotice(null);
      try {
        const found = await window.updater.lookupApplication(id);
        if (!mounted.current) return;

        const track = () => {
          if (trackedIds.some((tracked) => tracked.toLowerCase() === id.toLowerCase())) return;
          const next = [...trackedIds, id];
          setTrackedIds(next);
          storeTrackedIds(next);
        };

        if (found.status === 'update') {
          setApps((current) =>
            current.some((application) => appKey(application) === appKey(found.app))
              ? current
              : [...current, found.app],
          );
          track();
          setNotice(
            `Added ${found.app.name} — an update is available. It will be re-checked on every scan.`,
          );
        } else if (found.status === 'up-to-date') {
          track();
          setNotice(
            `"${id}" is installed and already up to date. It is now tracked and will appear here when an update arrives.`,
          );
        } else {
          setError(
            `"${id}" was not found as installed through WinGet, Chocolatey, or Scoop, so nothing was added. For WinGet the ID looks like Publisher.App — run \`winget search <name>\` in a terminal if unsure.`,
          );
        }
      } catch (cause) {
        if (!mounted.current) return;
        setError(cause instanceof Error ? cause.message : `Could not look up "${id}".`);
      } finally {
        if (mounted.current) setAdding(false);
      }
    },
    [busy, checking, adding, trackedIds],
  );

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

  const updateApps = useCallback(
    async (targets: UpdatableApplication[]) => {
      if (busy || targets.length === 0) return;
      setBusy(true);
      setError(null);
      setProgress({ completed: 0, total: targets.length, overall: 0 });

      try {
        const outcomes = await window.updater.updateAll(targets.map(toRequest));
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
    },
    [busy],
  );

  const cancel = useCallback(async () => {
    await window.updater.cancel();
  }, []);

  const pending = apps.filter((app) => app.state !== 'updated');

  const selectedIds = new Set<string>();
  for (const id of selectedManually) selectedIds.add(id);
  for (const id of selectedBySize) {
    if (!sizeExcluded.has(id)) selectedIds.add(id);
  }
  const selectedApps = apps.filter((app) => selectedIds.has(appKey(app)) && !isManualOnly(app));

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredApps = trimmedQuery
    ? apps.filter((app) =>
        [app.name, app.packageId, app.publisher, app.installSource]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(trimmedQuery),
      )
    : apps;
  const countWithin50Mb = apps.filter(
    (app) => !isManualOnly(app) && hasKnownSizeWithin(app, SIZE_50_MB),
  ).length;
  const countWithin100Mb = apps.filter(
    (app) => !isManualOnly(app) && hasKnownSizeWithin(app, SIZE_100_MB),
  ).length;
  const countWithin500Mb = apps.filter(
    (app) => !isManualOnly(app) && hasKnownSizeWithin(app, SIZE_500_MB),
  ).length;
  const countWithin1Gb = apps.filter(
    (app) => !isManualOnly(app) && hasKnownSizeWithin(app, SIZE_1_GB),
  ).length;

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
        {notice ? <div className="banner banner-info">{notice}</div> : null}

        {hasChecked ? (
          <div className="toolbar">
            <input
              className="search-input"
              type="search"
              placeholder="Search applications…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              disabled={busy}
              aria-label="Search applications"
            />
            <form
              className="add-form"
              onSubmit={(event) => {
                event.preventDefault();
                const id = addId;
                setAddId('');
                void addById(id);
              }}
            >
              <input
                className="add-input"
                type="text"
                placeholder="Add by package ID, e.g. Amazon.Kiro"
                value={addId}
                onChange={(event) => setAddId(event.target.value)}
                disabled={busy || checking || adding}
                aria-label="Package ID to add"
                spellCheck={false}
              />
              <button
                className="button button-secondary"
                type="submit"
                disabled={busy || checking || adding || !addId.trim()}
              >
                {adding ? 'Adding…' : 'Add'}
              </button>
            </form>
          </div>
        ) : null}

        {filteredApps.length === 0 && apps.length > 0 && trimmedQuery ? (
          <div className="empty-state">
            <p className="empty-title">No applications match “{searchQuery.trim()}”.</p>
          </div>
        ) : (
          <AppTable
            apps={filteredApps}
            busy={busy}
            hasChecked={hasChecked}
            checking={checking}
            selectedIds={selectedIds}
            onToggleSelect={toggleSelected}
            onUpdate={(app) => void updateOne(app)}
          />
        )}
      </main>

      <Footer
        count={pending.length}
        installedCount={installedCount}
        busy={busy}
        progress={progress}
        selectedCount={selectedApps.length}
        within50Mb={within50Mb}
        within100Mb={within100Mb}
        within500Mb={within500Mb}
        within1Gb={within1Gb}
        within50Count={countWithin50Mb}
        within100Count={countWithin100Mb}
        within500Count={countWithin500Mb}
        within1GbCount={countWithin1Gb}
        onToggleWithin50={(checked) => toggleSizeLimit('within50Mb', checked)}
        onToggleWithin100={(checked) => toggleSizeLimit('within100Mb', checked)}
        onToggleWithin500={(checked) => toggleSizeLimit('within500Mb', checked)}
        onToggleWithin1Gb={(checked) => toggleSizeLimit('within1Gb', checked)}
        onUpdateSelected={() => void updateApps(selectedApps)}
        onUpdateAll={() => void updateApps(apps)}
        onCancel={() => void cancel()}
      />
    </div>
  );
}
