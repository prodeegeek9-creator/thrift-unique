import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import Icon from './ui/Icon.jsx';
import { useTenant } from '../lib/TenantContext.jsx';
import { fetchStoreSettings } from '../lib/storefront.js';
import { keys } from '../lib/queryKeys.js';

// What a new store still has to do, on the overview until it is done or put
// away. In the order that gets it selling.
const STEPS = [
  ['listing', 'Add your first item', 'Send a photo on WhatsApp, or add it here', '/dashboard/listings'],
  ['bank', 'Add your bank account', 'So we can pay you', '/dashboard/payouts'],
  ['whatsapp', 'Link your WhatsApp', 'To post items to your Status', '/dashboard/channels'],
  ['look', 'Add your logo', 'It tops your store page', '/dashboard/storefront'],
  ['about', 'Say what you sell', 'A line or two about your store', '/dashboard/storefront'],
  ['contact', 'Say where you are', 'Your town or address', '/dashboard/storefront'],
  ['delivery', 'Set your delivery areas and fees', 'So buyers stop asking', '/dashboard/storefront'],
];

const put = (id) => `vw-setup-away-${id}`;
const isAway = (id) => {
  try {
    return localStorage.getItem(put(id)) === '1';
  } catch {
    return false;
  }
};

export default function SetupList() {
  const { tenant, role } = useTenant();
  const id = tenant?.id;
  const [away, setAway] = useState(null);
  const hidden = !id || !['owner', 'manager'].includes(role) || away === id || isAway(id);
  const { data } = useQuery({
    queryKey: keys.storeSettings(id),
    queryFn: () => fetchStoreSettings(id),
    enabled: !hidden,
    staleTime: 60_000,
  });
  if (hidden || !data) return null;
  const left = STEPS.filter(([key]) => !data.setup[key]);
  if (!left.length) return null;

  return (
    <section className="card p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold text-ink">Finish setting up your store</h2>
        <span className="shrink-0 text-xs text-muted">{STEPS.length - left.length} of {STEPS.length} done</span>
      </div>
      <ul className="mt-2 divide-y divide-line">
        {left.slice(0, 3).map(([key, title, why, to]) => (
          <li key={key}>
            <Link to={to} className="flex items-center gap-3 py-2.5">
              <span className="h-5 w-5 shrink-0 rounded-full border-2 border-line" />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block text-sm font-medium text-ink">{title}</span>
                <span className="block text-xs text-muted">{why}</span>
              </span>
              <Icon name="chevron" className="h-4 w-4 -rotate-90 text-muted" />
            </Link>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => {
          setAway(id);
          try {
            localStorage.setItem(put(id), '1');
          } catch { /* shown again next time */ }
        }}
        className="mt-1 text-xs text-muted hover:text-ink"
      >
        Hide this
      </button>
    </section>
  );
}
