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
      <button className="button button-secondary" onClick={onCheck} disabled={checking || disabled}>
        {checking ? 'Checking…' : 'Check for Updates'}
      </button>
    </header>
  );
}
