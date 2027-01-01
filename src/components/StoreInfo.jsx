import { formatNaira } from '../lib/money.js';

// Where a store delivers and what it costs, and how to find it. On the store's
// page and, for delivery, on every item.

const fee = (v) => (v == null ? 'Ask' : Number(v) === 0 ? 'Free' : formatNaira(v));

export function Delivery({ store, className = '' }) {
  const rows = store?.delivery ?? [];
  if (!rows.length && !store?.delivery_note) return null;
  return (
    <section className={className}>
      <h2 className="font-display text-sm font-semibold text-ink">Delivery and pickup</h2>
      {rows.length ? (
        <ul className="mt-2 divide-y divide-line rounded-card border border-line bg-surface text-sm">
          {rows.map((d, i) => (
            <li key={i} className="flex items-baseline justify-between gap-4 px-3 py-2">
              <span className="min-w-0 break-words text-ink">
                {d.kind === 'pickup' ? `Pick up: ${d.area}` : d.area}
                {d.eta ? <span className="block text-xs text-muted">{d.eta}</span> : null}
              </span>
              <span className="shrink-0 font-medium text-ink">{fee(d.fee)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {store.delivery_note ? <p className="mt-2 whitespace-pre-line text-sm text-text">{store.delivery_note}</p> : null}
      {/* Checkout charges the item alone. */}
      {rows.some((d) => d.kind !== 'pickup' && Number(d.fee) !== 0) ? (
        <p className="mt-2 text-xs text-muted">Delivery is paid to the store separately. It isn't added at checkout.</p>
      ) : null}
    </section>
  );
}

const phoneText = (n) => (/^234\d{10}$/.test(n) ? `0${n.slice(3, 6)} ${n.slice(6, 9)} ${n.slice(9)}` : `+${n}`);

export function Contact({ store, className = '' }) {
  const place = [store.address, store.city, store.state].filter(Boolean).join(', ');
  const rows = [
    place && { label: 'Address', text: place, href: store.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}` : null, out: true },
    store.hours && { label: 'Open', text: store.hours },
    store.phone && { label: 'Call', text: phoneText(store.phone), href: `tel:+${store.phone}` },
    store.email && { label: 'Email', text: store.email, href: `mailto:${store.email}` },
    store.instagram && { label: 'Instagram', text: `@${store.instagram}`, href: `https://www.instagram.com/${store.instagram}/`, out: true },
  ].filter(Boolean);
  if (!rows.length) return null;
  return (
    <section className={className}>
      <h2 className="font-display text-sm font-semibold text-ink">Find us</h2>
      <dl className="mt-2 divide-y divide-line rounded-card border border-line bg-surface text-sm">
        {rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-4 px-3 py-2">
            <dt className="shrink-0 text-muted">{r.label}</dt>
            <dd className="min-w-0 break-words text-right text-ink">
              {r.href ? (
                <a href={r.href} {...(r.out ? { target: '_blank', rel: 'noreferrer' } : {})} className="font-medium text-green">
                  {r.text}
                </a>
              ) : (
                r.text
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
