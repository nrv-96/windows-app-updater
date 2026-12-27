import { useState } from 'react';
import type { UpdatableApplication } from '../../types';
import { formatBytes } from '../../utils/format';

interface AppTableProps {
  apps: UpdatableApplication[];
  busy: boolean;
  hasChecked: boolean;
  checking: boolean;
  selectedIds: ReadonlySet<string>;
  onToggleSelect: (app: UpdatableApplication, checked: boolean) => void;
  onOpenLog: (app: UpdatableApplication) => void;
  onUpdate: (app: UpdatableApplication) => void;
}

function installedLabel(app: UpdatableApplication): string {
  if (!app.installedVersionKnown) return 'Unknown';
  return app.installedVersion || 'Unknown';
}

function statusLabel(app: UpdatableApplication): string | null {
  switch (app.state) {
    case 'queued':
      return app.message ?? 'Queued…';
    case 'updating':
      return app.message ?? 'Updating…';
    case 'updated':
      return app.message ?? 'Updated';
    case 'failed':
      return app.message ?? 'Failed';
    case 'skipped':
      return app.message ?? 'Skipped';
    case 'manual':
      return app.message ?? 'Manual update required';
    default:
      return null;
  }
}

type SortKey = 'name' | 'installedVersion' | 'availableVersion' | 'updateSizeBytes';

interface SortState {
  key: SortKey;
  direction: 'asc' | 'desc';
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function compareApps(a: UpdatableApplication, b: UpdatableApplication, sort: SortState): number {
  const dir = sort.direction === 'asc' ? 1 : -1;

  if (sort.key === 'updateSizeBytes') {
    // Unknown sizes always stay last, whichever direction is active.
    if (a.updateSizeBytes == null && b.updateSizeBytes == null) return 0;
    if (a.updateSizeBytes == null) return 1;
    if (b.updateSizeBytes == null) return -1;
    return (a.updateSizeBytes - b.updateSizeBytes) * dir;
  }

  const textA =
    sort.key === 'name'
      ? a.name
      : sort.key === 'installedVersion'
        ? installedLabel(a)
        : a.availableVersion || '—';
  const textB =
    sort.key === 'name'
      ? b.name
      : sort.key === 'installedVersion'
        ? installedLabel(b)
        : b.availableVersion || '—';
  return compareText(textA, textB) * dir;
}

export function AppTable({
  apps,
  busy,
  hasChecked,
  checking,
  selectedIds,
  onToggleSelect,
  onOpenLog,
  onUpdate,
}: AppTableProps) {
  const [sort, setSort] = useState<SortState | null>(null);

  const toggleSort = (key: SortKey) => {
    setSort((prev) =>
      prev?.key === key
        ? { key, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
        : { key, direction: 'asc' },
    );
  };

  const sortedApps = sort ? [...apps].sort((a, b) => compareApps(a, b, sort)) : apps;

  const sortableHeader = (label: string, key: SortKey, className?: string) => (
    <th
      className={className}
      aria-sort={
        sort?.key === key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined
      }
    >
      <button
        type="button"
        className="sort-button"
        onClick={() => toggleSort(key)}
        title={`Sort by ${label.toLowerCase()}`}
      >
        {label}
        <span className="sort-indicator" aria-hidden="true">
          {sort?.key === key ? (sort.direction === 'asc' ? '▲' : '▼') : ''}
        </span>
      </button>
    </th>
  );

  if (apps.length === 0) {
    return (
      <div className="empty-state">
        {checking || !hasChecked ? (
          <p className="empty-title">Looking for updates…</p>
        ) : (
          <>
            <p className="empty-title">All applications are up to date.</p>
            <p className="empty-subtitle">Nothing needs to be updated right now.</p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th className="col-select">
              <span className="sr-only">Select for update</span>
            </th>
            {sortableHeader('Application', 'name', 'col-application')}
            {sortableHeader('Installed', 'installedVersion', 'col-version')}
            {sortableHeader('Available', 'availableVersion', 'col-version')}
            {sortableHeader('Size', 'updateSizeBytes', 'col-size')}
            <th className="col-action">Action</th>
          </tr>
        </thead>
        <tbody>
          {sortedApps.map((app) => {
            const status = statusLabel(app);
            const running = app.state === 'updating';
            const manual = app.state === 'manual' || app.requiresManualUpdate;
            // A finished update always shows a full bar (the last download
            // poll can lag the completed download); terminal failure or
            // manual states show no stale partial bar.
            const percent =
              app.state === 'updated'
                ? app.downloadPercent !== undefined
                  ? 100
                  : undefined
                : app.state === 'updating' || app.state === 'queued'
                  ? app.downloadPercent
                  : undefined;

            return (
              <tr
                key={`${app.manager}-${app.packageId}`}
                className={running ? 'row row-busy' : 'row'}
                onClick={(event) => {
                  const target = event.target as HTMLElement;
                  if (target.closest('button, a, input, textarea, select')) return;
                  // A drag that selected text is a copy gesture, not a click.
                  if (window.getSelection()?.toString()) return;
                  if (busy || running || manual) return;
                  onToggleSelect(app, !selectedIds.has(`${app.manager}:${app.packageId}`));
                }}
              >
                <td className="col-select">
                  <input
                    type="checkbox"
                    checked={selectedIds.has(`${app.manager}:${app.packageId}`)}
                    disabled={busy || running || manual}
                    onChange={(event) => onToggleSelect(app, event.target.checked)}
                    aria-label={`Select ${app.name} for update`}
                    title={manual ? 'Manual update required' : undefined}
                  />
                </td>
                <td className="col-application">
                  <div className="app-name" title={app.name}>
                    {app.name}
                  </div>
                  <div className="app-meta">
                    {app.publisher ? <span>{app.publisher}</span> : null}
                    {app.publisher && app.installSource ? <span className="dot">·</span> : null}
                    {app.installSource ? <span>{app.installSource}</span> : null}
                    {app.alsoManagedBy && app.alsoManagedBy.length > 0 ? (
                      <>
                        <span className="dot">·</span>
                        <span title="This application is also known to another package manager.">
                          also {app.alsoManagedBy.join(', ')}
                        </span>
                      </>
                    ) : null}
                    <span className="dot">·</span>
                    <span className="package-id" title={app.packageId}>
                      {app.packageId}
                    </span>
                  </div>
                  {status ? (
                    <div className={`status status-${app.state}`} title={status}>
                      {running ? <span className="spinner" aria-hidden="true" /> : null}
                      {status}
                      {app.state === 'failed' || app.state === 'manual' ? (
                        <button
                          type="button"
                          className="log-link"
                          onClick={() => onOpenLog(app)}
                          title="Open the log in File Explorer"
                        >
                          Open log
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {percent !== undefined ? (
                    <div
                      className="row-progress"
                      role="progressbar"
                      aria-valuenow={percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div className="row-progress-fill" style={{ width: `${percent}%` }} />
                    </div>
                  ) : null}
                </td>
                <td className="col-version version-installed">
                  {installedLabel(app)}
                </td>
                <td className="col-version version-available">{app.availableVersion || '—'}</td>
                <td className="col-size size-value">{formatBytes(app.updateSizeBytes)}</td>
                <td className="col-action">
                  {manual ? (
                    <span className="manual-label">Manual</span>
                  ) : (
                    <button
                      className="button button-primary button-small"
                      onClick={() => onUpdate(app)}
                      disabled={busy || running}
                    >
                      {running ? 'Updating…' : 'Update'}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
