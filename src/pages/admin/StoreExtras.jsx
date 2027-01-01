import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '../../lib/ToastContext.jsx';
import { setPetSite, setStoreAddon, setStoreLimit } from '../../lib/admin.js';
import { formatNaira } from '../../lib/money.js';
import { Box, FIELD, SaveRow } from './form.jsx';

// One store's add-ons and allowances, on its page in the console.

export function AddonsCard({ tenant, entitlements, catalog, isOwner, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState(null);
  const held = entitlements?.addons ?? [];
  const offered = (catalog?.addons ?? []).filter((a) => a.active || held.some((h) => h.id === a.id));

  const save = useMutation({
    mutationFn: (body) => setStoreAddon(tenant.id, body),
    onSuccess: () => {
      toast('Add-ons saved', 'success');
      setForm(null);
      onSaved();
    },
    onError: (e) => toast(e.message, 'error'),
  });

  // What it has of it now, or the add-on's own price.
  const pick = (id) => {
    const has = held.find((h) => h.id === id);
    const price = has?.price ?? offered.find((a) => a.id === id)?.price;
    setForm({ addon: id, quantity: String(has?.quantity ?? 1), price: price == null ? '' : String(Number(price)) });
  };

  return (
    <section className="card p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-ink">Add-ons</h2>
        {isOwner && !form && offered.length ? (
          <button type="button" onClick={() => pick(offered[0].id)} className="text-xs font-semibold text-green">
            Add or change
          </button>
        ) : null}
      </div>
      {held.length ? (
        <ul className="mt-2 space-y-1 text-sm">
          {held.map((a) => (
            <li key={a.id} className="flex justify-between gap-3">
              <span className="text-text">
                {a.name}
                {a.quantity > 1 ? ` × ${a.quantity}` : ''}
              </span>
              <span className="text-ink">{Number(a.price) ? formatNaira(a.price * a.quantity) : 'Free'}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-muted">None.</p>
      )}
      {form ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(form);
          }}
        >
          <Box label="Add-on">
            <select value={form.addon} onChange={(e) => pick(e.target.value)} className={FIELD}>
              {offered.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </Box>
          <div className="grid grid-cols-2 gap-2">
            <Box label="How many" hint="0 takes it away.">
              <input
                required
                inputMode="numeric"
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                className={FIELD}
              />
            </Box>
            <Box label="Price each a month (₦)" hint="0 for free.">
              <input inputMode="decimal" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} className={FIELD} />
            </Box>
          </div>
          <p className="mt-2 text-[11px] text-muted">
            Added to the plan fee from the next invoice. A store whose plan fee is 0 pays nothing for add-ons either.
          </p>
          <SaveRow busy={save.isPending} onCancel={() => setForm(null)} />
        </form>
      ) : null}
    </section>
  );
}

export function LimitsCard({ tenant, entitlements, isOwner, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState(null);
  const limits = entitlements?.limits ?? [];
  const open = limits.find((l) => l.meter === form?.meter);

  const save = useMutation({
    mutationFn: (body) => setStoreLimit(tenant.id, body),
    onSuccess: () => {
      toast('Limit saved', 'success');
      setForm(null);
      onSaved();
    },
    onError: (e) => toast(e.message, 'error'),
  });

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-ink">Limits</h2>
      <ul className="mt-2 space-y-1.5 text-sm">
        {limits.map((l) => (
          <li key={l.meter} className="flex items-baseline gap-2">
            <span className="flex-1 text-text">
              {l.name}
              {l.override ? <span className="text-[11px] text-amber"> · set for this store</span> : null}
              {l.status === 'soon' ? <span className="text-[11px] text-muted"> · not counted yet</span> : null}
            </span>
            <span className="tabular-nums text-ink">
              {l.used} of {l.allowance ?? 'no limit'}
              {l.topup ? ` + ${l.topup}` : ''}
            </span>
            {isOwner ? (
              <button
                type="button"
                onClick={() => setForm({ meter: l.meter, allowance: l.allowance == null ? '' : String(l.allowance), topup: '' })}
                className="text-xs font-semibold text-green"
              >
                Edit<span className="sr-only"> {l.name}</span>
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {open ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(form.topup ? { meter: open.meter, topup: form.topup } : { meter: open.meter, allowance: form.allowance });
          }}
          className="mt-3 border-t border-line pt-1"
        >
          <div className="grid grid-cols-2 gap-2">
            <Box label={`${open.name}${open.kind === 'monthly' ? ' a month' : ''}`} hint="Blank for no limit.">
              <input
                inputMode="numeric"
                disabled={Boolean(form.topup)}
                value={form.allowance}
                onChange={(e) => setForm({ ...form, allowance: e.target.value })}
                className={FIELD}
              />
            </Box>
            {open.kind === 'monthly' ? (
              <Box label="Or give extra once" hint="Lasts until used.">
                <input inputMode="numeric" value={form.topup} onChange={(e) => setForm({ ...form, topup: e.target.value })} className={FIELD} />
              </Box>
            ) : null}
          </div>
          {open.override ? (
            <button
              type="button"
              disabled={save.isPending}
              onClick={() => save.mutate({ meter: open.meter, reset: true })}
              className="mt-2 text-xs font-semibold text-green"
            >
              Use the plan's limit again
            </button>
          ) : null}
          <SaveRow busy={save.isPending} onCancel={() => setForm(null)} />
        </form>
      ) : null}
    </section>
  );
}

// For a store whose pets go to a site of its own. It starts on the settings
// every pet store shares; its own connection is what lets a second one have a
// different site.
export function PetSiteCard({ tenant, petSite, isOwner, onSaved }) {
  const toast = useToast();
  const move = useMutation({
    mutationFn: (own) => setPetSite(tenant.id, own),
    onSuccess: (_, own) => {
      toast(own ? 'It has its own connection now' : 'Back on the shared settings', 'success');
      onSaved();
    },
    onError: (e) => toast(e.message, 'error'),
  });
  if (!petSite) return null;

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-ink">Pet site</h2>
      <p className="mt-1 break-all text-xs text-muted">{petSite.url ?? 'Not set up'}</p>
      <p className="mt-2 text-sm text-ink">{petSite.own ? 'On its own connection.' : 'On the settings shared by all pet stores.'}</p>
      {isOwner && (petSite.own || petSite.url) ? (
        <button
          type="button"
          disabled={move.isPending}
          onClick={() => {
            const ask = petSite.own
              ? 'Put this store back on the shared settings?'
              : 'Give this store its own connection to its site? It uses the same address and key as now, and the site is checked first.';
            if (confirm(ask)) move.mutate(!petSite.own);
          }}
          className="mt-3 w-full rounded-pill border border-line py-1.5 text-xs font-semibold text-ink hover:bg-surface-2 disabled:opacity-50"
        >
          {move.isPending ? 'Checking the site…' : petSite.own ? 'Go back to the shared settings' : 'Give it its own connection'}
        </button>
      ) : null}
    </section>
  );
}
