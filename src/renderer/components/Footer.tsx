interface FooterProps {
  count: number;
  installedCount: number;
  busy: boolean;
  progress: { completed: number; total: number; overall: number } | null;
  selectedCount: number;
  within50Mb: boolean;
  within100Mb: boolean;
  within500Mb: boolean;
  within1Gb: boolean;
  within50Count: number;
  within100Count: number;
  within500Count: number;
  within1GbCount: number;
  onToggleWithin50: (checked: boolean) => void;
  onToggleWithin100: (checked: boolean) => void;
  onToggleWithin500: (checked: boolean) => void;
  onToggleWithin1Gb: (checked: boolean) => void;
  onUpdateSelected: () => void;
  onUpdateAll: () => void;
  onCancel: () => void;
}

export function Footer({
  count,
  installedCount,
  busy,
  progress,
  selectedCount,
  within50Mb,
  within100Mb,
  within500Mb,
  within1Gb,
  within50Count,
  within100Count,
  within500Count,
  within1GbCount,
  onToggleWithin50,
  onToggleWithin100,
  onToggleWithin500,
  onToggleWithin1Gb,
  onUpdateSelected,
  onUpdateAll,
  onCancel,
}: FooterProps) {
  const percent = progress ? Math.round(progress.overall * 100) : 0;
  const sizeDisabled = busy || count === 0;

  return (
    <footer className="footer">
      <div className="footer-left">
        <label className="size-check">
          <input
            type="checkbox"
            checked={within50Mb}
            disabled={sizeDisabled}
            onChange={(event) => onToggleWithin50(event.target.checked)}
          />
          {within50Count > 0 ? `≤ 50 MB (${within50Count})` : '≤ 50 MB'}
        </label>
        <label className="size-check">
          <input
            type="checkbox"
            checked={within100Mb}
            disabled={sizeDisabled}
            onChange={(event) => onToggleWithin100(event.target.checked)}
          />
          {within100Count > 0 ? `≤ 100 MB (${within100Count})` : '≤ 100 MB'}
        </label>
        <label className="size-check">
          <input
            type="checkbox"
            checked={within500Mb}
            disabled={sizeDisabled}
            onChange={(event) => onToggleWithin500(event.target.checked)}
          />
          {within500Count > 0 ? `≤ 500 MB (${within500Count})` : '≤ 500 MB'}
        </label>
        <label className="size-check">
          <input
            type="checkbox"
            checked={within1Gb}
            disabled={sizeDisabled}
            onChange={(event) => onToggleWithin1Gb(event.target.checked)}
          />
          {within1GbCount > 0 ? `≤ 1 GB (${within1GbCount})` : '≤ 1 GB'}
        </label>
        <button
          className="button button-primary"
          onClick={onUpdateSelected}
          disabled={busy || selectedCount === 0}
        >
          {selectedCount > 0 ? `Update Selected (${selectedCount})` : 'Update Selected'}
        </button>
        <button
          className="button button-secondary"
          onClick={onUpdateAll}
          disabled={busy || count === 0}
        >
          {count > 0 ? `Update All (${count})` : 'Update All'}
        </button>
        {busy ? (
          <button className="button button-ghost" onClick={onCancel}>
            Stop
          </button>
        ) : null}
      </div>

      <div className="footer-status">
        <span className="footer-count">
          {count === 1 ? '1 update available' : `${count} updates available`}
        </span>
        {installedCount > 0 ? (
          <span className="footer-installed">{installedCount} applications scanned</span>
        ) : null}
      </div>

      <div className="footer-progress">
        {progress ? (
          <>
            <div className="progress-track" role="progressbar" aria-valuenow={percent}>
              <div className="progress-bar" style={{ width: `${percent}%` }} />
            </div>
            <span className="progress-label">
              {progress.completed} / {progress.total}
            </span>
          </>
        ) : null}
      </div>
    </footer>
  );
}
