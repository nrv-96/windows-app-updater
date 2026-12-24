interface HeaderProps {
  lastChecked: string | null;
  checking: boolean;
  disabled: boolean;
  onCheck: () => void;
}

function formatTimestamp(value: string | null): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Never';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function Header({ lastChecked, checking, disabled, onCheck }: HeaderProps) {
  return (
    <header className="header">
      <div className="header-titles">
        <h1 className="app-title">Windows App Updater</h1>
        <p className="last-checked">Last checked: {formatTimestamp(lastChecked)}</p>
      </div>
      <button
        className="button button-secondary button-with-icon"
        onClick={onCheck}
        disabled={checking || disabled}
      >
        <svg
          className={checking ? 'refresh-icon refresh-icon-spinning' : 'refresh-icon'}
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="23 4 23 10 17 10" />
          <polyline points="1 20 1 14 7 14" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
        {checking ? 'Checking…' : 'Refresh'}
      </button>
    </header>
  );
}
