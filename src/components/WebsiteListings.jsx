import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import StatusPill from './ui/StatusPill.jsx';
import { useToast } from '../lib/ToastContext.jsx';
import { keys } from '../lib/queryKeys.js';
import { formatNaira } from '../lib/money.js';
import { relative } from '../lib/time.js';
import { fetchWebsiteListings, publishListings } from '../lib/websites.js';

// Which listings are on one website, with a switch for each, and what happened
// to the ones that had trouble.

const PAGE = 20;

function stateOf(l) {
  if (!l.enabled) return l.state && l.waiting ? ['queued', 'Coming off'] : ['archived', 'Not there'];
  if (l.state === 'failed') return ['failed', 'Needs a look'];
  if (l.state === 'gone') return ['rejected', 'Deleted there'];
  if (l.waiting) return ['queued', 'On the way'];
  return { live: ['posted', 'There'], sold: ['sold', 'Sold out there'], hidden: ['archived', 'Hidden there'] }[l.state] ?? ['queued', 'On the way'];
}

export default function WebsiteListings({ tenantId, site, onChange }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(PAGE);
  const key = keys.websiteListings(tenantId, site.id);
  const { data, error } = useQuery({
    queryKey: key,
    queryFn: () => fetchWebsiteListings(tenantId, site.id),
    refetchInterval: (q) => (q.state.data?.some((l) => l.waiting) ? 8_000 : false),
  });

  const set = useMutation({
    mutationFn: ({ product, on }) => publishListings(tenantId, { id: site.id, on, products: [product] }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      onChange();
    },
    onError: (e) => toast(e.message, 'error'),
  });

  if (error) return <p role="alert" className="mt-4 text-sm text-red">{error.message}</p>;
  if (!data) return <div className="mt-4 h-24 animate-pulse rounded-lg bg-surface-2" />;
  if (!data.length) return <p className="mt-4 text-sm text-muted">You have nothing on sale yet.</p>;

  const trouble = (l) => (l.enabled && ['failed', 'gone'].includes(l.state) ? 0 : 1);
  const found = data
    .filter((l) => l.title.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => trouble(a) - trouble(b));

  return (
    <div className="mt-4">
      {data.length > 8 ? (
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Find a listing"
          aria-label="Find a listing"
          className="mb-2 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-green/40"
        />
      ) : null}
      <ul className="divide-y divide-line rounded-lg border border-line">
        {found.slice(0, shown).map((l) => {
          const [status, label] = stateOf(l);
          const again = l.enabled && ['failed', 'gone'].includes(l.state);
          return (
            <li key={l.product_id} className="p-3">
              <div className="flex items-center gap-3">
                <input
                  type="checkbox"
                  checked={l.enabled}
                  disabled={set.isPending || (!l.enabled && l.status !== 'active')}
                  onChange={(e) => set.mutate({ product: l.product_id, on: e.target.checked })}
                  aria-label={`${l.title} on your website`}
                  className="h-4 w-4 shrink-0 accent-green"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-ink">{l.title}</p>
                  <p className="text-xs text-muted">
                    {formatNaira(l.price)}
                    {l.external_url && ['live', 'sold'].includes(l.state) ? (
                      <> · <a href={l.external_url} target="_blank" rel="noreferrer" className="font-semibold text-green">See it there</a></>
                    ) : null}
                  </p>
                </div>
                <StatusPill status={status} label={label} />
              </div>
              {l.last_error ? <p className="mt-1.5 pl-7 text-xs text-red">{l.last_error}</p> : null}
              {again ? (
                <button type="button" disabled={set.isPending} onClick={() => set.mutate({ product: l.product_id, on: true })} className="mt-1 pl-7 text-xs font-semibold text-green">
                  {l.state === 'gone' ? 'Put it back' : 'Try again'}
                </button>
              ) : null}
              {l.attempts.length ? (
                <details className="mt-1 pl-7 text-xs text-muted">
                  <summary className="cursor-pointer">What happened</summary>
                  <ul className="mt-1 space-y-0.5">
                    {l.attempts.map((a) => (
                      <li key={a.created_at} className={a.ok ? '' : 'text-red'}>
                        {relative(a.created_at)}: {a.detail ?? { publish: 'Put on the website', remove: 'Taken off the website' }[a.action] ?? 'Updated'}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </li>
          );
        })}
        {!found.length ? <li className="p-3 text-sm text-muted">Nothing by that name.</li> : null}
      </ul>
      {found.length > shown ? (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="mt-2 text-xs font-semibold text-green">Show more</button>
      ) : null}
    </div>
  );
}
