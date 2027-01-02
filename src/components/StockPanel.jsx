import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { addStock, fetchStockHistory, movementLabel, putBackOnSale } from '../lib/inventory.js';
import { keys } from '../lib/queryKeys.js';
import { dateTime } from '../lib/time.js';

// A listing that is off sale, and how to bring it back: more stock for one
// that sold out, or simply putting back one that was taken down.
export function BackOnSale({ tenantId, listing, onDone, onError }) {
  const [quantity, setQuantity] = useState('1');
  const sold = listing.status === 'sold';
  const hasOptions = Boolean(listing.variant_label);
  const needsStock = sold || listing.quantity_available < 1;
  const back = useMutation({
    mutationFn: () => {
      const n = Number(quantity);
      if (needsStock && !(Number.isInteger(n) && n > 0)) throw new Error('Enter how many you have, e.g. 1.');
      return sold ? addStock(tenantId, listing.id, n) : putBackOnSale(tenantId, listing.id, n);
    },
    onSuccess: () => onDone('Back on sale'),
    onError,
  });

  return (
    <div className="mt-4 rounded-lg bg-surface-2 p-3">
      <p className="text-sm font-medium text-ink">{sold ? 'This has sold out.' : 'This is off sale. Buyers can’t see it.'}</p>
      {needsStock && hasOptions ? (
        <p className="mt-1 text-xs text-muted">
          {sold ? 'Got more? Set the stock of each option below and save: it goes back on sale.' : 'Set the stock of each option below and save, then put it back on sale.'}
        </p>
      ) : (
        <div className="mt-2 flex items-center gap-2">
          {needsStock ? (
            <input
              value={quantity}
              maxLength={4}
              inputMode="numeric"
              aria-label="How many do you have?"
              onChange={(e) => setQuantity(e.target.value)}
              className="w-20 rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-green/40"
            />
          ) : null}
          <button
            type="button"
            disabled={back.isPending}
            onClick={() => back.mutate()}
            className="flex-1 rounded-pill bg-green py-2 text-sm font-semibold text-white disabled:opacity-60"
          >
            {back.isPending ? 'Saving…' : sold ? 'Add stock and put back on sale' : 'Put back on sale'}
          </button>
        </div>
      )}
    </div>
  );
}

// Where the stock went. Fetched only when opened.
export function StockHistory({ tenantId, listingId }) {
  const [open, setOpen] = useState(false);
  const { data, isLoading, isError } = useQuery({
    queryKey: keys.stockHistory(tenantId, listingId),
    queryFn: () => fetchStockHistory(tenantId, listingId),
    enabled: open,
  });
  return (
    <div className="mt-4 border-t border-line pt-3">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-xs font-semibold text-green">
        {open ? 'Hide stock history' : 'Stock history'}
      </button>
      {!open ? null : isLoading ? (
        <div className="mt-2 h-16 animate-pulse rounded-lg bg-surface-2" />
      ) : isError ? (
        <p className="mt-2 text-xs text-muted">Couldn’t load it. Try again in a moment.</p>
      ) : !data.length ? (
        <p className="mt-2 text-xs text-muted">Nothing has changed yet.</p>
      ) : (
        <ul className="mt-2 divide-y divide-line text-xs">
          {data.map((m) => (
            <li key={m.id} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="min-w-0">
                <span className="text-ink">{movementLabel(m)}</span>
                {m.variant_name ? <span className="text-muted"> · {m.variant_name}</span> : null}
                <span className="block text-[11px] text-muted">{dateTime(m.created_at)}</span>
              </span>
              <span className="shrink-0 text-right">
                <span className={`font-semibold ${m.delta < 0 ? 'text-red' : 'text-green'}`}>{m.delta > 0 ? `+${m.delta}` : `−${Math.abs(m.delta)}`}</span>
                <span className="block text-[11px] text-muted">{m.balance} left</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
