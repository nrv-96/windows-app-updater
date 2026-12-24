interface FooterProps {
  count: number;
  installedCount: number;
  busy: boolean;
  progress: { completed: number; total: number; overall: number } | null;
  onUpdateAll: () => void;
  onCancel: () => void;
}

export function Footer({ count, installedCount, busy, progress, onUpdateAll, onCancel }: FooterProps) {
  const percent = progress ? Math.round(progress.overall * 100) : 0;

  return (
    <footer className="footer">
      <div className="footer-left">
        <button
          className="button button-primary"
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
