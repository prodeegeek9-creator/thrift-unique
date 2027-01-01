import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchStockSettings, saveStockSettings } from '../lib/inventory.js';
import { keys, tenantScope } from '../lib/queryKeys.js';
import { useToast } from '../lib/ToastContext.jsx';

// When the store is told that something is running low.
export default function StockSettings({ tenantId, canEdit }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: keys.stockSettings(tenantId), queryFn: () => fetchStockSettings(tenantId), enabled: Boolean(tenantId) });
  const [level, setLevel] = useState('2');
  const [alert, setAlert] = useState(true);
  useEffect(() => {
    if (!data) return;
    setLevel(String(data.low_stock_at));
    setAlert(data.alert_whatsapp);
  }, [data]);

  const save = useMutation({
    mutationFn: () => {
      if (!/^\d{1,4}$/.test(level.trim())) throw new Error('Enter a number, e.g. 2.');
      return saveStockSettings(tenantId, { low_stock_at: Number(level), alert_whatsapp: alert });
    },
    onSuccess: () => {
      toast('Saved', 'success');
      qc.invalidateQueries(tenantScope(tenantId));
    },
    onError: (e) => toast(e.message, 'error'),
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      className="card mt-4 max-w-lg p-5"
    >
      <h2 className="text-sm font-semibold text-ink">Low stock</h2>
      <p className="mt-0.5 text-sm text-muted">Be warned before something you sell a lot of runs out.</p>
      <label className="mt-4 flex items-center gap-2 text-sm text-ink">
        Warn me when
        <input
          value={level}
          disabled={!canEdit}
          maxLength={4}
          inputMode="numeric"
          aria-label="How many left"
          onChange={(e) => setLevel(e.target.value)}
          className="w-16 rounded-lg border border-line bg-surface px-3 py-2 text-center text-sm outline-none focus:border-green/40 disabled:bg-surface-2"
        />
        or fewer are left
      </label>
      <p className="mt-1 text-[11px] text-muted">You can set a different number on any listing. One-of-a-kind items never warn you.</p>
      <label className="mt-3 flex items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={alert} disabled={!canEdit} onChange={(e) => setAlert(e.target.checked)} className="h-4 w-4 accent-green" />
        Also tell me on WhatsApp
      </label>
      {canEdit ? (
        <button type="submit" disabled={save.isPending} className="mt-4 rounded-pill bg-green px-5 py-2 text-sm font-semibold text-white disabled:opacity-60">
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
      ) : null}
    </form>
  );
}
