// The form pieces the console's editors share.

export const FIELD =
  'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none focus:border-green/40';

export function Box({ label, hint, children }) {
  return (
    <label className="mt-3 block">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-muted">{hint}</span> : null}
    </label>
  );
}

export function Check({ checked, onChange, label }) {
  return (
    <label className="flex items-start gap-2 text-[13px] text-ink">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 accent-green"
      />
      {label}
    </label>
  );
}

export function SaveRow({ busy, onCancel }) {
  return (
    <div className="mt-4 flex gap-2">
      <button type="submit" disabled={busy} className="flex-1 rounded-pill bg-green py-2 text-sm font-semibold text-white disabled:opacity-50">
        {busy ? 'Saving…' : 'Save'}
      </button>
      <button type="button" onClick={onCancel} className="rounded-pill border border-line px-5 py-2 text-sm font-medium text-ink">
        Cancel
      </button>
    </div>
  );
}
