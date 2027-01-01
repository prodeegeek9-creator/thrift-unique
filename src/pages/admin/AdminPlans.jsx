import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { fetchPlans, saveAddon, savePlan } from '../../lib/admin.js';
import { formatNaira } from '../../lib/money.js';
import { Box, Check, FIELD, SaveRow } from './form.jsx';

// What Vendwyze sells: each plan's price, commission, features and limits, and
// the add-ons. Saving here changes it everywhere at once: the homepage, the
// WhatsApp sign-up, the Billing page, and what every store on the plan can do.
export default function AdminPlans({ operator }) {
  const isOwner = operator?.level === 'owner';
  const qc = useQueryClient();
  const toast = useToast();
  // { kind: 'plan' | 'addon', item } while one is open; item null for a new one.
  const [editing, setEditing] = useState(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['admin', 'plans'], queryFn: fetchPlans });

  const save = useMutation({
    mutationFn: ({ kind, body }) => (kind === 'plan' ? savePlan(body) : saveAddon(body)),
    onSuccess: () => {
      setEditing(null);
      qc.invalidateQueries({ queryKey: ['admin'] });
      toast('Saved. It is live now.', 'success');
    },
    onError: (e) => toast(e.message, 'error'),
  });

  if (isLoading) return <LoadingRows rows={5} />;
  if (error) return <p className="card p-4 text-sm text-red">{error.message}</p>;

  const open = (kind, item) => setEditing({ kind, item });
  const isOpen = (kind, item) => editing?.kind === kind && editing.item?.id === item?.id;
  const form = (kind, item) => {
    const Form = kind === 'plan' ? PlanForm : AddonForm;
    return (
      <Form
        item={item}
        catalog={data}
        busy={save.isPending}
        onCancel={() => setEditing(null)}
        onSave={(body) => save.mutate({ kind, body })}
      />
    );
  };

  return (
    <>
      <PageHeader
        title="Plans & add-ons"
        subtitle={isOwner ? 'Changes here go live as soon as you save.' : 'Only owners can change these.'}
      />

      <div className="space-y-3">
        {data.plans.map((p) =>
          isOpen('plan', p) ? (
            <div key={p.id}>{form('plan', p)}</div>
          ) : (
            <Card
              key={p.id}
              title={p.name}
              tag={p.on_sale ? 'On sale' : 'Not on sale'}
              live={p.on_sale}
              onEdit={isOwner ? () => open('plan', p) : null}
              lines={[
                `${p.price == null ? 'No price yet' : `${formatNaira(p.price)} a month`} · ${
                  p.commission_negotiable ? `commission agreed per store, ${Number(p.commission_pct)}% until then` : `${Number(p.commission_pct)}% commission`
                }`,
                `${p.stores} ${p.stores === 1 ? 'store' : 'stores'}`,
                listNames(data.features, p.features) || 'No extra features',
                limitLine(data.meters, p.limits) || 'No limits',
              ]}
            />
          )
        )}
        {isOwner ? isOpen('plan', null) ? form('plan', null) : <Add label="New plan" onClick={() => open('plan', null)} /> : null}
      </div>

      <h2 className="mb-1 mt-8 font-display text-lg font-semibold text-ink">Add-ons</h2>
      <p className="mb-3 text-sm text-muted">Extras on top of a plan. Give one to a store from that store's page.</p>
      <div className="space-y-3">
        {data.addons.map((a) =>
          isOpen('addon', a) ? (
            <div key={a.id}>{form('addon', a)}</div>
          ) : (
            <Card
              key={a.id}
              title={a.name}
              tag={a.active ? 'Offered' : 'Not offered'}
              live={a.active}
              onEdit={isOwner ? () => open('addon', a) : null}
              lines={[
                a.price == null ? 'No price yet' : `${formatNaira(a.price)} a month`,
                `${a.stores} ${a.stores === 1 ? 'store' : 'stores'}`,
                listNames(data.features, a.features),
                limitLine(data.meters, a.limits, '+'),
              ]}
            />
          )
        )}
        {isOwner ? isOpen('addon', null) ? form('addon', null) : <Add label="New add-on" onClick={() => open('addon', null)} /> : null}
      </div>
    </>
  );
}

const listNames = (all, keys) => all.filter((x) => keys.includes(x.key)).map((x) => x.name).join(', ');
const limitLine = (meters, limits, sign = '') =>
  meters.filter((m) => limits?.[m.key] != null).map((m) => `${m.name}: ${sign}${limits[m.key]}`).join(', ');

function Card({ title, tag, live, lines, onEdit }) {
  return (
    <section className="card p-4">
      <div className="flex items-center gap-2">
        <h3 className="font-display text-base font-semibold text-ink">{title}</h3>
        <span
          className={`rounded-pill px-2 py-0.5 text-[10px] font-semibold ${live ? 'bg-green-lt text-green' : 'bg-surface-2 text-muted'}`}
        >
          {tag}
        </span>
        {onEdit ? (
          <button type="button" onClick={onEdit} className="ml-auto text-xs font-semibold text-green">
            Edit<span className="sr-only"> {title}</span>
          </button>
        ) : null}
      </div>
      {lines.filter(Boolean).map((l) => (
        <p key={l} className="mt-1 text-[13px] text-text">
          {l}
        </p>
      ))}
    </section>
  );
}

const Add = ({ label, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="w-full rounded-card border border-dashed border-line py-3 text-sm font-medium text-muted hover:text-ink"
  >
    + {label}
  </button>
);

const str = (v) => (v == null ? '' : String(Number(v)));

function PlanForm({ item, catalog, busy, onCancel, onSave }) {
  const [f, setF] = useState({
    name: item?.name ?? '',
    summary: item?.summary ?? '',
    highlights: (item?.highlights ?? []).join('\n'),
    coming_soon: item?.coming_soon ?? '',
    price: str(item?.price),
    commission_pct: str(item?.commission_pct ?? 8),
    commission_negotiable: item?.commission_negotiable ?? false,
    rank: str(item?.rank),
    on_sale: item?.on_sale ?? false,
    features: item?.features ?? [],
    limits: item?.limits ?? {},
  });
  const set = (key) => (v) => setF((p) => ({ ...p, [key]: v }));
  const repriced = item?.stores_at_price > 0 && f.price !== str(item.price);
  const lost = item?.stores > 0 ? item.features.filter((k) => !f.features.includes(k)) : [];

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ ...f, id: item?.id, highlights: f.highlights.split('\n') });
      }}
      className="card p-4 ring-2 ring-gold"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Box label="Name">
          <input required maxLength={40} value={f.name} onChange={(e) => set('name')(e.target.value)} className={FIELD} />
        </Box>
        <Box label="Price a month (₦)" hint="Blank while you decide. It can't go on sale without one.">
          <input inputMode="decimal" value={f.price} onChange={(e) => set('price')(e.target.value.replace(/[₦,\s]/g, ''))} className={FIELD} />
        </Box>
        <Box label="Commission on each sale (%)" hint="For stores that join from now on. A store's own rate is on its page.">
          <input required inputMode="decimal" value={f.commission_pct} onChange={(e) => set('commission_pct')(e.target.value)} className={FIELD} />
        </Box>
        <Box label="Place in the order" hint="A smaller number comes first. Blank puts a new plan last.">
          <input inputMode="numeric" value={f.rank} onChange={(e) => set('rank')(e.target.value)} className={FIELD} />
        </Box>
      </div>
      <Box label="One line about it">
        <input maxLength={300} value={f.summary} onChange={(e) => set('summary')(e.target.value)} className={FIELD} />
      </Box>
      <Box label="What sellers see it includes" hint="One per line.">
        <textarea rows={5} value={f.highlights} onChange={(e) => set('highlights')(e.target.value)} className={FIELD} />
      </Box>
      <Box label="Coming soon (optional)">
        <input maxLength={200} value={f.coming_soon} onChange={(e) => set('coming_soon')(e.target.value)} className={FIELD} />
      </Box>

      <FeaturePicker
        features={catalog.features}
        value={f.features}
        onChange={set('features')}
        hint="Buyer protection decides when a store is paid. If you move it between plans, have the Terms and Refunds pages updated too: they name the plans."
      />
      <LimitFields title="Limits" hint="Blank means no limit." meters={catalog.meters} value={f.limits} onChange={set('limits')} />

      <div className="mt-4 space-y-2">
        <Check checked={f.on_sale} onChange={set('on_sale')} label="On sale: shown on the homepage, at sign-up and under Billing" />
        <Check checked={f.commission_negotiable} onChange={set('commission_negotiable')} label="Commission is agreed with each store" />
      </div>

      {repriced ? (
        <Warning>
          {item.stores_at_price} {item.stores_at_price === 1 ? 'store on this plan pays' : 'stores on this plan pay'} the new price from
          their next invoice. Invoices already sent don't change.
        </Warning>
      ) : null}
      {lost.length ? (
        <Warning>
          Saving switches off {listNames(catalog.features, lost)} for the {item.stores === 1 ? 'store' : `${item.stores} stores`} on this
          plan, unless one has it from an add-on or you switched it on for them.
        </Warning>
      ) : null}
      <SaveRow busy={busy} onCancel={onCancel} />
    </form>
  );
}

function AddonForm({ item, catalog, busy, onCancel, onSave }) {
  const [f, setF] = useState({
    name: item?.name ?? '',
    description: item?.description ?? '',
    price: str(item?.price),
    active: item?.active ?? true,
    features: item?.features ?? [],
    limits: item?.limits ?? {},
  });
  const set = (key) => (v) => setF((p) => ({ ...p, [key]: v }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ ...f, id: item?.id });
      }}
      className="card p-4 ring-2 ring-gold"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Box label="Name">
          <input required maxLength={60} value={f.name} onChange={(e) => set('name')(e.target.value)} className={FIELD} />
        </Box>
        <Box label="Price a month for each (₦)" hint="Stores that already have it keep the price they were given.">
          <input inputMode="decimal" value={f.price} onChange={(e) => set('price')(e.target.value.replace(/[₦,\s]/g, ''))} className={FIELD} />
        </Box>
      </div>
      <Box label="Description">
        <input maxLength={300} value={f.description} onChange={(e) => set('description')(e.target.value)} className={FIELD} />
      </Box>
      <FeaturePicker features={catalog.features} value={f.features} onChange={set('features')} />
      <LimitFields title="Adds to the plan's limits" hint="For each one the store has." meters={catalog.meters} value={f.limits} onChange={set('limits')} />
      <div className="mt-4">
        <Check checked={f.active} onChange={set('active')} label="Offered" />
      </div>
      <SaveRow busy={busy} onCancel={onCancel} />
    </form>
  );
}

const Warning = ({ children }) => <p className="mt-3 rounded-lg bg-amber-lt px-3 py-2 text-xs text-amber">{children}</p>;

function FeaturePicker({ features, value, onChange, hint }) {
  return (
    <fieldset className="mt-4">
      <legend className="text-xs font-medium text-muted">Features</legend>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {features.map((f) => (
          <Check
            key={f.key}
            checked={value.includes(f.key)}
            onChange={(on) => onChange(on ? [...value, f.key] : value.filter((k) => k !== f.key))}
            label={f.status === 'soon' ? `${f.name} (not built yet)` : f.name}
          />
        ))}
      </div>
      {hint ? <p className="mt-2 text-[11px] text-muted">{hint}</p> : null}
    </fieldset>
  );
}

function LimitFields({ title, hint, meters, value, onChange }) {
  return (
    <fieldset className="mt-4">
      <legend className="text-xs font-medium text-muted">{title}</legend>
      <p className="text-[11px] text-muted">{hint}</p>
      <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
        {meters.map((m) => (
          <Box
            key={m.key}
            label={`${m.name}${m.kind === 'monthly' ? ' a month' : ''}`}
            hint={m.status === 'soon' ? 'Not counted yet' : null}
          >
            <input
              inputMode="numeric"
              value={value[m.key] ?? ''}
              onChange={(e) => onChange({ ...value, [m.key]: e.target.value.trim() })}
              className={FIELD}
            />
          </Box>
        ))}
      </div>
    </fieldset>
  );
}
