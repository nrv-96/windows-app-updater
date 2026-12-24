import type { UpdatableApplication } from '../../types';
import { formatBytes } from '../../utils/format';

interface AppTableProps {
  apps: UpdatableApplication[];
  busy: boolean;
  hasChecked: boolean;
  checking: boolean;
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

export function AppTable({ apps, busy, hasChecked, checking, onUpdate }: AppTableProps) {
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
            <th className="col-application">Application</th>
            <th className="col-version">Installed</th>
            <th className="col-version">Available</th>
            <th className="col-size">Size</th>
            <th className="col-action">Action</th>
          </tr>
        </thead>
        <tbody>
          {apps.map((app) => {
            const status = statusLabel(app);
            const running = app.state === 'updating';
            const manual = app.state === 'manual' || app.requiresManualUpdate;
            const percent = app.downloadPercent;

            return (
              <tr key={`${app.manager}-${app.packageId}`} className={running ? 'row row-busy' : 'row'}>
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
