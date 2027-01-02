import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Icon from '../../components/ui/Icon.jsx';
import { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { Field } from '../../components/ListingEditor.jsx';
import { useTenant } from '../../lib/TenantContext.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { checkStoreDomain, fetchStoreSettings, removeStoreDomain, saveStoreSettings, setStoreDomain } from '../../lib/storefront.js';
import { storeUrl } from '../../lib/tenants.js';
import { copyText } from '../../lib/shareKit.js';
import { uploadListingPhoto } from '../../lib/uploads.js';
import { imageUrl } from '../../lib/images.js';
import { parseNaira } from '../../lib/money.js';
import { supportDeepLink } from '../../lib/whatsapp.js';
import { NIGERIAN_STATES } from '../../lib/profileRules.js';
import { keys, tenantScope } from '../../lib/queryKeys.js';

// The store's own web page: how it looks, what it says, where it delivers,
// what Google shows, and its own address (worker/routes/storeSettings.js).

const INPUT =
  'w-full rounded-lg border border-line bg-surface px-3 py-2 text-base outline-none focus:border-green/40 disabled:bg-surface-2 disabled:text-muted sm:text-sm';
const TEXT = [
  'about', 'address', 'city', 'state', 'hours', 'phone', 'email', 'instagram', 'delivery_note', 'seo_title', 'seo_description',
];
let nextKey = 1;
const line = (d = {}) => ({ key: nextKey++, kind: d.kind ?? 'delivery', area: d.area ?? '', fee: d.fee == null ? '' : String(Number(d.fee)), eta: d.eta ?? '' });
const formOf = ({ store, delivery }) => ({
  ...Object.fromEntries(TEXT.map((k) => [k, store[k] ?? ''])),
  logo_url: store.logo_url ?? null,
  cover_url: store.cover_url ?? null,
  delivery: delivery.map(line),
});

export default function StorePage() {
  const { tenant, role } = useTenant();
  const tenantId = tenant?.id;
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: keys.storeSettings(tenantId),
    queryFn: () => fetchStoreSettings(tenantId),
    enabled: Boolean(tenantId),
  });

  return (
    <>
      <PageHeader title="Store page" subtitle="Your shop on the web. Share one link and buyers see everything you have." />
      <div className="max-w-2xl space-y-4">
        <Share tenant={tenant} domain={data?.domain} views={data?.views} />
        {isLoading ? <LoadingRows /> : null}
        {isError ? (
          <p className="card p-5 text-sm text-muted">
            Your store page's details didn't load.{' '}
            <button type="button" onClick={() => refetch()} className="font-semibold text-green">
              Try again
            </button>
          </p>
        ) : null}
        {data ? (
          <>
            <Details key={tenantId} tenant={tenant} data={data} canEdit={['owner', 'manager'].includes(role)} />
            <Domain tenant={tenant} domain={data.domain} isOwner={role === 'owner'} />
          </>
        ) : null}
      </div>
    </>
  );
}

// ── The link ─────────────────────────────────────────────────────────────────

function Share({ tenant, domain, views }) {
  const toast = useToast();
  const url = domain?.status === 'active' && domain.allowed ? `https://${domain.hostname}` : storeUrl(tenant?.slug);
  const live = tenant?.status === 'active';
  const copy = async () => toast((await copyText(url)) ? 'Link copied' : "Couldn't copy. Press and hold the link to copy it.", 'success');

  return (
    <section className="card p-5">
      <h2 className="text-sm font-semibold text-ink">Your link</h2>
      <p className="mt-1 break-all text-sm font-medium text-green">{url?.replace(/^https?:\/\//, '')}</p>
      {live ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={copy} className="rounded-pill bg-green px-4 py-2 text-sm font-semibold text-white">
            Copy link
          </button>
          <a
            href={`https://wa.me/?text=${encodeURIComponent(`Shop ${tenant.name}: ${url}`)}`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 rounded-pill border border-line px-4 py-2 text-sm font-semibold text-ink"
          >
            <Icon name="whatsapp" className="h-4 w-4 text-green" />
            Share
          </a>
          <a href={url} target="_blank" rel="noreferrer" className="rounded-pill border border-line px-4 py-2 text-sm font-semibold text-ink">
            View
          </a>
        </div>
      ) : (
        <p className="mt-2 text-sm text-muted">It opens once your store is approved. You can set it up now.</p>
      )}
      {views ? (
        <dl className="mt-4 grid grid-cols-3 gap-2 border-t border-line pt-4 text-center">
          {[
            ['Visitors', views.visitors],
            ['Items opened', views.item_views],
            ['WhatsApp taps', views.whatsapp_taps],
          ].map(([label, n]) => (
            <div key={label}>
              <dd className="font-display text-lg font-semibold text-ink">{Number(n).toLocaleString('en-NG')}</dd>
              <dt className="text-[11px] text-muted">{label}</dt>
            </div>
          ))}
          <p className="col-span-3 text-[11px] text-muted">
            The last {views.days} days, not counting you and your team.
            {views.top_items?.length ? ` Most opened: ${views.top_items[0].title}.` : ''}
          </p>
        </dl>
      ) : null}
    </section>
  );
}

// ── What it says ─────────────────────────────────────────────────────────────

function Details({ tenant, data, canEdit }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [form, setForm] = useState(() => formOf(data));
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState(null);
  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
    setError(null);
  };
  const type = (key) => ({ value: form[key], disabled: !canEdit, onChange: (e) => set({ [key]: e.target.value }) });

  // Saved somewhere else since, with nothing typed here to lose.
  const unsaved = useRef(false);
  unsaved.current = dirty;
  useEffect(() => {
    if (!unsaved.current) setForm(formOf(data));
  }, [data]);

  const save = useMutation({
    mutationFn: async () => {
      const delivery = form.delivery
        .filter((d) => d.area.trim() || d.fee || d.eta.trim())
        .map(({ kind, area, fee, eta }) => {
          const amount = fee.trim() === '' ? null : Number(fee) === 0 ? 0 : parseNaira(fee);
          if (fee.trim() && amount == null) throw new Error(`The fee for ${area || 'a delivery area'} should be a number, e.g. 2500.`);
          return { kind, area, fee: amount, eta };
        });
      await saveStoreSettings(tenant.id, { store: form, delivery });
    },
    onSuccess: () => {
      setDirty(false);
      unsaved.current = false;
      toast('Store page saved', 'success');
      qc.invalidateQueries(tenantScope(tenant.id));
    },
    onError: (e) => setError(e.message),
  });

  const row = (key, patch) => set({ delivery: form.delivery.map((d) => (d.key === key ? { ...d, ...patch } : d)) });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      className="space-y-4"
    >
      <section className="card p-5">
        <h2 className="text-sm font-semibold text-ink">Look</h2>
        <Picture
          label="Cover photo" hint="A wide photo across the top: your shop, or your best pieces."
          tenantId={tenant.id} path={form.cover_url} disabled={!canEdit} onChange={(cover_url) => set({ cover_url })}
          shape="h-28 w-full rounded-lg"
        />
        <Picture
          label="Logo" tenantId={tenant.id} path={form.logo_url} disabled={!canEdit} onChange={(logo_url) => set({ logo_url })}
          shape="h-20 w-20 rounded-full"
        />
        <Field label="About your store" hint={`${form.about.length}/600`}>
          <textarea rows={3} maxLength={600} placeholder="What you sell, and why people buy from you." className={INPUT} {...type('about')} />
        </Field>
        <p className="mt-3 text-xs text-muted">
          The name and colour are in <Link to="/dashboard/settings" className="font-semibold text-green">Settings</Link>.
        </p>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-ink">Contact and location</h2>
        <p className="mt-0.5 text-xs text-muted">Everything here is shown to buyers. Leave out what you'd rather keep private.</p>
        <Field label="Address">
          <input maxLength={200} placeholder="Shop 12, Tejuosho Market" className={INPUT} {...type('address')} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Town or city">
            <input maxLength={80} placeholder="Yaba" className={INPUT} {...type('city')} />
          </Field>
          <Field label="State">
            <select className={INPUT} {...type('state')}>
              <option value="">Choose…</option>
              {NIGERIAN_STATES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Opening hours">
          <input maxLength={120} placeholder="Mon to Sat, 9am to 6pm" className={INPUT} {...type('hours')} />
        </Field>
        <div className="grid gap-x-3 sm:grid-cols-3">
          <Field label="Phone for calls">
            <input inputMode="tel" placeholder="0803 123 4567" className={INPUT} {...type('phone')} />
          </Field>
          <Field label="Email">
            <input type="email" maxLength={120} className={INPUT} {...type('email')} />
          </Field>
          <Field label="Instagram">
            <input placeholder="@adasthrift" autoCapitalize="none" className={INPUT} {...type('instagram')} />
          </Field>
        </div>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-ink">Delivery and pickup</h2>
        <p className="mt-0.5 text-xs text-muted">
          Shown on your page and on every item, so buyers stop asking. Checkout charges for the item only: you collect the delivery fee yourself.
        </p>
        <ul className="mt-3 space-y-3">
          {form.delivery.map((d) => (
            <li key={d.key} className="rounded-lg border border-line p-3">
              <div className="flex items-center justify-between gap-3">
                <select aria-label="Delivery or pickup" value={d.kind} disabled={!canEdit} onChange={(e) => row(d.key, { kind: e.target.value })} className={`${INPUT} !w-auto`}>
                  <option value="delivery">Delivery to</option>
                  <option value="pickup">Pickup at</option>
                </select>
                {canEdit ? (
                  <button type="button" onClick={() => set({ delivery: form.delivery.filter((x) => x.key !== d.key) })} className="px-1 text-xs font-semibold text-muted hover:text-red">
                    Remove
                  </button>
                ) : null}
              </div>
              <input aria-label="Area" value={d.area} disabled={!canEdit} maxLength={80} placeholder={d.kind === 'pickup' ? 'Our shop in Yaba' : 'Lagos Mainland'} onChange={(e) => row(d.key, { area: e.target.value })} className={`${INPUT} mt-2`} />
              <div className="mt-2 grid grid-cols-2 gap-2">
                <input aria-label="Fee in naira" value={d.fee} disabled={!canEdit} inputMode="numeric" placeholder="Fee (₦)" onChange={(e) => row(d.key, { fee: e.target.value })} className={INPUT} />
                <input aria-label="How long it takes" value={d.eta} disabled={!canEdit} maxLength={60} placeholder="1 to 2 days" onChange={(e) => row(d.key, { eta: e.target.value })} className={INPUT} />
              </div>
            </li>
          ))}
        </ul>
        {canEdit && form.delivery.length < 20 ? (
          <button type="button" onClick={() => set({ delivery: [...form.delivery, line()] })} className="mt-3 flex items-center gap-1 text-sm font-semibold text-green">
            <Icon name="plus" className="h-4 w-4" />
            Add an area
          </button>
        ) : null}
        <p className="mt-2 text-[11px] text-muted">Fee: 0 shows as Free. Empty shows as Ask.</p>
        <Field label="Note (optional)">
          <textarea rows={2} maxLength={400} placeholder="e.g. We send outside Lagos by GIG, every Friday." className={INPUT} {...type('delivery_note')} />
        </Field>
      </section>

      <section className="card p-5">
        <h2 className="text-sm font-semibold text-ink">On Google</h2>
        <div className="mt-3 rounded-lg border border-line p-3">
          <p className="truncate text-xs text-muted">{storeUrl(tenant.slug)?.replace(/^https?:\/\//, '')}</p>
          <p className="truncate text-base text-[#1a0dab]">{form.seo_title || tenant.name}</p>
          <p className="line-clamp-2 text-xs text-text">
            {form.seo_description || form.about || 'Order on WhatsApp, payment protected by Vendwyze.'}
          </p>
        </div>
        <Field label="Title (optional)" hint="Left empty, we use your store's name.">
          <input maxLength={70} placeholder={tenant.name} className={INPUT} {...type('seo_title')} />
        </Field>
        <Field label="Description (optional)" hint="Left empty, we use the start of About your store.">
          <textarea rows={2} maxLength={170} className={INPUT} {...type('seo_description')} />
        </Field>
      </section>

      {canEdit ? (
        // Above the phone's tab bar, and only when there is something to save.
        <div className={dirty ? 'sticky bottom-0 z-10 rounded-card border border-line bg-surface p-3 shadow-pop max-lg:bottom-2' : ''}>
          {error ? <p role="alert" className="mb-2 text-sm text-red">{error}</p> : null}
          <button type="submit" disabled={!dirty || save.isPending} className="w-full rounded-pill bg-green py-2.5 text-sm font-semibold text-white disabled:opacity-60">
            {save.isPending ? 'Saving…' : 'Save store page'}
          </button>
        </div>
      ) : (
        <p className="text-xs text-muted">Only the store's owner and managers can change this.</p>
      )}
    </form>
  );
}

function Picture({ label, hint, tenantId, path, onChange, shape, disabled }) {
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function pick(file) {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      onChange(await uploadListingPhoto(tenantId, file));
    } catch (err) {
      setError(err?.message ?? 'That photo could not be uploaded.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-4">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {path ? (
        <img src={imageUrl(path)} alt={label} className={`${shape} bg-surface-2 object-cover`} />
      ) : (
        <div className={`${shape} grid place-items-center border border-dashed border-line text-xs text-muted`}>{busy ? '…' : 'None yet'}</div>
      )}
      {disabled ? null : (
        <div className="mt-1.5 flex gap-4 text-xs font-semibold">
          <button type="button" disabled={busy} onClick={() => input.current?.click()} className="text-green disabled:opacity-60">
            {busy ? 'Uploading…' : path ? 'Change' : 'Add a photo'}
          </button>
          {path && !busy ? (
            <button type="button" onClick={() => onChange(null)} className="text-muted">
              Remove
            </button>
          ) : null}
        </div>
      )}
      {error ? <p className="mt-1 text-xs text-red">{error}</p> : hint ? <p className="mt-1 text-[11px] text-muted">{hint}</p> : null}
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label={label}
        className="hidden"
        onChange={(e) => {
          pick(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </div>
  );
}

// ── Its own address ──────────────────────────────────────────────────────────

const STATUS = {
  pending: ['Waiting for your record', 'bg-amber-lt text-amber'],
  issuing: ['Almost there', 'bg-amber-lt text-amber'],
  active: ['Live', 'bg-green-lt text-green'],
};

function Domain({ tenant, domain, isOwner }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const [sure, setSure] = useState(false);
  const act = useMutation({
    mutationFn: (run) => run(),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.storeSettings(tenant.id) }),
    onError: (e) => toast(e.message, 'error'),
  });
  const copy = async (text) => toast((await copyText(text)) ? 'Copied' : "Couldn't copy.", 'success');

  const head = (
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-sm font-semibold text-ink">Your own domain</h2>
      {domain.hostname ? (
        <span className={`rounded-pill px-2 py-0.5 text-[11px] font-semibold ${STATUS[domain.status][1]}`}>{STATUS[domain.status][0]}</span>
      ) : null}
    </div>
  );

  if (!domain.hostname && (!domain.allowed || !domain.ready)) {
    const ask = supportDeepLink(tenant);
    return (
      <section className="card p-5">
        {head}
        <p className="mt-1 text-sm text-muted">
          {domain.allowed
            ? "Use an address like www.yourstore.com for this page. It isn't open yet: we'll tell you when it is."
            : 'Use an address like www.yourstore.com for this page. It is an extra on top of your plan.'}
        </p>
        {!domain.allowed && ask ? (
          <a href={ask} className="mt-3 inline-block text-sm font-semibold text-green">
            Ask us about it
          </a>
        ) : null}
      </section>
    );
  }

  if (!domain.hostname) {
    return (
      <section className="card p-5">
        {head}
        <p className="mt-1 text-sm text-muted">Already bought one? Type it here. We'll show you the one record to add where you bought it.</p>
        {isOwner ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              act.mutate(() => setStoreDomain(tenant.id, typed));
            }}
            className="mt-3 flex gap-2"
          >
            <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Your domain" placeholder="www.yourstore.com" autoCapitalize="none" autoCorrect="off" inputMode="url" className={`${INPUT} min-w-0`} />
            <button type="submit" disabled={!typed.trim() || act.isPending} className="shrink-0 rounded-pill bg-green px-5 text-sm font-semibold text-white disabled:opacity-60">
              {act.isPending ? 'Adding…' : 'Add'}
            </button>
          </form>
        ) : (
          <p className="mt-2 text-xs text-muted">Only the store's owner can add one.</p>
        )}
      </section>
    );
  }

  const name = domain.hostname.split('.')[0];
  return (
    <section className="card p-5">
      {head}
      <p className="mt-1 break-all text-sm font-medium text-ink">{domain.hostname}</p>
      {domain.status === 'active' ? (
        <p className="mt-1 text-sm text-muted">
          {domain.allowed ? 'Your store opens here. The Vendwyze link still works too.' : 'The extra has ended, so this address sends buyers to your Vendwyze link.'}
        </p>
      ) : (
        <>
          <p className="mt-3 text-sm text-text">
            Go to where you bought the domain, open its DNS settings, and add this record:
          </p>
          <dl className="mt-2 divide-y divide-line rounded-lg border border-line text-sm">
            {[['Type', 'CNAME'], ['Name', name], ['Value', domain.target]].map(([label, value]) => (
              <div key={label} className="flex items-center gap-3 px-3 py-2">
                <dt className="w-12 shrink-0 text-muted">{label}</dt>
                <dd className="min-w-0 flex-1 break-all font-mono text-[13px] text-ink">{value}</dd>
                {label === 'Type' ? null : (
                  <button type="button" onClick={() => copy(value)} className="shrink-0 text-xs font-semibold text-green">
                    Copy
                  </button>
                )}
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs text-muted">
            {domain.status === 'issuing'
              ? 'The record is right. The security certificate is being made, which usually takes a few minutes.'
              : domain.problem ?? 'Then check it here. We also look every hour by ourselves.'}
            {domain.status === 'issuing' && domain.problem ? ` ${domain.problem}` : ''}
          </p>
        </>
      )}
      {isOwner ? (
        <div className="mt-3 flex items-center gap-4">
          {domain.status === 'active' ? null : (
            <button type="button" disabled={act.isPending} onClick={() => act.mutate(() => checkStoreDomain(tenant.id))} className="rounded-pill bg-green px-5 py-2 text-sm font-semibold text-white disabled:opacity-60">
              {act.isPending ? 'Checking…' : 'Check now'}
            </button>
          )}
          <button
            type="button"
            disabled={act.isPending}
            onClick={() => {
              if (!sure) return setSure(true);
              setSure(false);
              act.mutate(() => removeStoreDomain(tenant.id));
            }}
            className="text-xs font-semibold text-muted hover:text-red"
          >
            {sure ? 'Tap again to remove it' : 'Remove domain'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
