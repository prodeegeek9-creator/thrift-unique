import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import StatusPill from '../../components/ui/StatusPill.jsx';
import WebsiteListings from '../../components/WebsiteListings.jsx';
import WebsiteSettings from '../../components/WebsiteSettings.jsx';
import { Field, INPUT } from '../../components/ListingEditor.jsx';
import { useTenant } from '../../lib/TenantContext.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { keys } from '../../lib/queryKeys.js';
import {
  KINDS, checkWebsite, disconnectWebsite, fetchWebsites, finishWebsite, importProducts, publishListings, saveWebsite, startWebsite, takeReturn,
} from '../../lib/websites.js';

// The store's own websites: connect one, see how it is doing, and choose what
// goes on it.

const MAIN = 'rounded-pill bg-green px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50';
const PLAIN = 'rounded-pill border border-line bg-surface px-4 py-2 text-xs font-semibold text-ink hover:bg-surface-2 disabled:opacity-50';

export default function Websites() {
  const { tenant } = useTenant();
  const tenantId = tenant?.id;
  const toast = useToast();
  const qc = useQueryClient();
  const [back] = useState(takeReturn);
  // What connecting is waiting for: { id, kind, secret?, note? }.
  const [step, setStep] = useState(back ? { ...back, password: undefined } : null);
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState(null); // the one just connected

  const { data: sites, error } = useQuery({
    queryKey: keys.websites(tenantId),
    queryFn: () => fetchWebsites(tenantId),
    enabled: Boolean(tenantId),
    refetchInterval: (q) => {
      const list = q.state.data ?? [];
      if (list.some((s) => s.import && !s.import.done)) return 4_000;
      return list.some((s) => s.status === 'connected' && s.counts.waiting) ? 10_000 : false;
    },
  });
  const refresh = () => qc.invalidateQueries({ queryKey: keys.websites(tenantId) });

  const finish = useMutation({
    mutationFn: (body) => finishWebsite(tenantId, body),
    onSuccess: (r) => {
      toast('Your website is connected', 'success');
      setStep(null);
      setAdding(false);
      setFresh(r.id);
      refresh();
    },
    onError: (e, body) => setStep((s) => ({ ...s, id: body.id, note: e.message })),
  });

  // Back from the website's own approval page.
  const returned = useRef(false);
  useEffect(() => {
    if (!back || !tenantId || returned.current) return;
    returned.current = true;
    if (back.refused) setStep({ ...back, note: 'You didn’t approve it on your website, so nothing was connected.' });
    else finish.mutate({ id: back.id, username: back.username, password: back.password });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [back, tenantId]);

  const start = useMutation({
    mutationFn: (body) => startWebsite(tenantId, body),
    onSuccess: (r, body) => {
      if (r.approve_url) window.location.assign(r.approve_url);
      else setStep({ id: r.id, kind: body.kind, secret: r.secret });
    },
  });

  const none = sites?.length === 0;
  const connecting = finish.isPending && !step?.secret && !step?.note;

  return (
    <>
      <PageHeader
        title="Your website"
        subtitle="What you list here goes on your own website too, and stays up to date."
        actions={sites?.length && !adding && !step ? <button type="button" className={PLAIN} onClick={() => setAdding(true)}>Connect another</button> : null}
      />

      {connecting ? <p role="status" className="card max-w-2xl p-4 text-sm text-ink">Checking your website…</p> : null}

      {step && !connecting ? (
        <Finish
          step={step}
          busy={finish.isPending}
          onFinish={(body) => {
            setStep((s) => ({ ...s, note: null }));
            finish.mutate({ id: step.id, ...body });
          }}
          onCancel={() => setStep(null)}
        />
      ) : null}

      {!step && (none || adding) ? (
        <Connect start={start} onCancel={none ? null : () => { start.reset(); setAdding(false); }} />
      ) : null}

      {error ? <p role="alert" className="text-sm text-red">{error.message}</p> : null}
      {!sites && !error ? <div className="h-40 max-w-2xl animate-pulse rounded-card bg-surface-2" /> : null}
      {(sites ?? []).map((site) => (
        <Site
          key={site.id}
          site={site}
          tenantId={tenantId}
          fresh={fresh === site.id}
          refresh={refresh}
          reconnect={() => start.mutate({ kind: site.kind, url: site.url, sure: true })}
          reconnecting={start.isPending ? null : start.error?.message}
        />
      ))}
    </>
  );
}

// ── CONNECTING ───────────────────────────────────────────────────────────────

function Connect({ start, onCancel }) {
  const [kind, setKind] = useState('woocommerce');
  const [url, setUrl] = useState('');
  return (
    <form
      className="card max-w-2xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate({ kind, url });
      }}
    >
      <h2 className="text-sm font-semibold text-ink">What kind of website do you have?</h2>
      <div className="mt-3 space-y-2">
        {KINDS.map((k) => (
          <label key={k.id} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${kind === k.id ? 'border-green bg-green-lt' : 'border-line'}`}>
            <input type="radio" name="kind" checked={kind === k.id} onChange={() => setKind(k.id)} className="mt-0.5 h-4 w-4 shrink-0 accent-green" />
            <span>
              <span className="block text-sm font-medium text-ink">{k.name}</span>
              <span className="block text-xs text-muted">{k.about}</span>
            </span>
          </label>
        ))}
      </div>
      <Field
        label={kind === 'custom' ? 'The address updates are sent to' : "Your website's address"}
        hint={kind === 'custom' ? 'Your developer gives you this.' : 'You’ll be taken there to sign in and press Approve. We never see your password.'}
      >
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder={kind === 'custom' ? 'https://myshop.com/vendwyze' : 'myshop.com'}
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          maxLength={400}
          className={INPUT}
        />
      </Field>
      {start.error ? <p role="alert" className="mt-3 text-sm text-red">{start.error.message}</p> : null}
      <div className="mt-4 flex gap-2">
        <button type="submit" disabled={start.isPending || !url.trim()} className={`${MAIN} flex-1`}>
          {start.isPending ? 'Looking for your website…' : 'Continue'}
        </button>
        {onCancel ? <button type="button" onClick={onCancel} className={PLAIN}>Cancel</button> : null}
      </div>
    </form>
  );
}

const KEY_HELP = {
  woocommerce: {
    title: 'Enter the key by hand',
    how: 'On your website, open WooCommerce → Settings → Advanced → REST API and press Add key. Pick Read/Write, press Generate, and copy the two codes here.',
    fields: [['consumer_key', 'Consumer key', 'ck_…'], ['consumer_secret', 'Consumer secret', 'cs_…']],
  },
  wordpress: {
    title: 'Enter an application password',
    how: 'On your website, open Users → Profile and find Application Passwords. Type Vendwyze as the name, press Add, and copy the password here. This is not the password you sign in with.',
    fields: [['username', 'Your username there', ''], ['password', 'Application password', 'xxxx xxxx xxxx xxxx']],
  },
};

// Approval didn't arrive, or there is none to give: the last step by hand.
function Finish({ step, busy, onFinish, onCancel }) {
  const [values, setValues] = useState({});
  const toast = useToast();
  const help = KEY_HELP[step.kind];
  const ready = !help || help.fields.every(([k]) => values[k]?.trim());
  return (
    <form
      className="card max-w-2xl p-4"
      onSubmit={(e) => {
        e.preventDefault();
        onFinish(values);
      }}
    >
      {step.note ? <p role="alert" className="mb-3 rounded-lg bg-amber-lt px-3 py-2 text-sm text-amber">{step.note}</p> : null}
      {help ? (
        <>
          <h2 className="text-sm font-semibold text-ink">{help.title}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">{help.how}</p>
          {help.fields.map(([key, label, placeholder]) => (
            <Field key={key} label={label}>
              <input
                value={values[key] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
                placeholder={placeholder}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={200}
                className={INPUT}
              />
            </Field>
          ))}
        </>
      ) : (
        <>
          <h2 className="text-sm font-semibold text-ink">Give this to your developer</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            It proves a message came from Vendwyze. It is shown once. When their side is ready, press Test and connect: we send a test message, and your website has to accept it.
          </p>
          {step.secret ? (
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-line bg-surface-2 p-3">
              <code className="min-w-0 flex-1 break-all text-xs text-ink">{step.secret}</code>
              <button
                type="button"
                className={PLAIN}
                onClick={() => navigator.clipboard.writeText(step.secret).then(() => toast('Copied', 'success'), () => toast('Select it and copy it by hand', 'error'))}
              >
                Copy
              </button>
            </div>
          ) : null}
          <a
            href="/website-guide.txt"
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-block text-xs font-semibold text-green"
          >
            The guide for developers
          </a>
        </>
      )}
      <div className="mt-4 flex gap-2">
        <button type="submit" disabled={busy || !ready} className={`${MAIN} flex-1`}>
          {busy ? 'Checking…' : help ? 'Connect' : 'Test and connect'}
        </button>
        <button type="button" onClick={onCancel} className={PLAIN}>{help ? 'Start again' : 'Cancel'}</button>
      </div>
    </form>
  );
}

// ── ONE WEBSITE ──────────────────────────────────────────────────────────────

const LIMITS = {
  woocommerce: 'Prices, stock, photos and details follow your listing. A sale or a new price on your shop comes back here. For an item with sizes, your shop shows the total.',
  wordpress: 'Each listing’s page is rewritten when the listing changes, so edit it here, not there. Changes made on your website don’t come back.',
  custom: 'Every change is sent to your website. Sales made there don’t come back, so mark those sold here.',
};

function Site({ site, tenantId, fresh, refresh, reconnect, reconnecting }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [open, setOpen] = useState(null); // 'listings' | 'settings' | 'import'
  const toggle = (what) => setOpen((o) => (o === what ? null : what));
  const { on, waiting, failed } = site.counts;
  const broken = site.status === 'broken';
  const importing = site.import && !site.import.done;

  const act = useMutation({
    mutationFn: (run) => run(),
    onSuccess: (said) => {
      if (said) toast(said, 'success');
      refresh();
      qc.invalidateQueries({ queryKey: keys.websiteListings(tenantId, site.id) });
      qc.invalidateQueries({ queryKey: ['tenant', tenantId, 'listings'] });
    },
    onError: (e) => {
      toast(e.message, 'error');
      refresh();
    },
  });

  const sendAll = () =>
    act.mutate(async () => {
      const { count } = await publishListings(tenantId, { id: site.id, on: true, all: true });
      return count ? `${count} listing${count === 1 ? ' is' : 's are'} on the way` : 'Everything on sale is already there, or you took it off';
    });

  return (
    <section className="card mt-4 max-w-2xl p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-ink">{site.name}</h2>
          <a href={site.kind === 'custom' ? new URL(site.url).origin : site.url} target="_blank" rel="noreferrer" className="block truncate text-xs text-muted hover:text-ink">
            {site.url.replace(/^https:\/\//, '')}
          </a>
        </div>
        <StatusPill status={broken ? 'failed' : 'posted'} label={broken ? 'Stopped working' : 'Connected'} />
      </div>

      {broken ? (
        <div className="mt-3 rounded-lg bg-red-lt p-3 text-sm text-red">
          <p>Your website stopped accepting updates{site.last_error ? `: ${site.last_error}` : ''}. Changes wait here until you connect it again.</p>
          {reconnecting ? <p role="alert" className="mt-1 font-medium">{reconnecting}</p> : null}
          <button type="button" onClick={reconnect} className={`${MAIN} mt-3`}>Connect it again</button>
        </div>
      ) : (
        <>
          <p className="mt-3 text-sm text-ink">
            {on} listing{on === 1 ? '' : 's'} there
            {waiting ? ` · ${waiting} on the way` : ''}
            {failed ? <span className="text-red"> · {failed} need{failed === 1 ? 's' : ''} a look</span> : null}
          </p>
          {site.last_error ? <p className="mt-1 text-xs text-amber">{site.last_error}</p> : null}

          {fresh ? (
            <p className="mt-3 rounded-lg bg-green-lt px-3 py-2 text-sm text-green">
              Connected. What you list from now on goes there by itself. To put up what you already have on sale, press Send all my listings.
            </p>
          ) : null}

          <label className="mt-3 flex items-center gap-2 text-sm text-ink">
            <input
              type="checkbox"
              checked={site.auto_publish}
              disabled={act.isPending}
              onChange={(e) => {
                const auto_publish = e.target.checked;
                act.mutate(async () => {
                  await saveWebsite(tenantId, { id: site.id, auto_publish });
                  return auto_publish ? 'New listings will go there' : 'New listings stay off it until you send them';
                });
              }}
              className="h-4 w-4 accent-green"
            />
            Put new listings there by themselves
          </label>

          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" disabled={act.isPending} onClick={sendAll} className={PLAIN}>Send all my listings</button>
            <button type="button" aria-expanded={open === 'listings'} onClick={() => toggle('listings')} className={PLAIN}>Choose listings</button>
            {site.can.import ? (
              <button type="button" disabled={importing} aria-expanded={open === 'import'} onClick={() => toggle('import')} className={PLAIN}>Bring in its products</button>
            ) : null}
            {site.kind !== 'custom' ? (
              <button type="button" aria-expanded={open === 'settings'} onClick={() => toggle('settings')} className={PLAIN}>Where they go</button>
            ) : null}
          </div>

          {open === 'listings' ? <WebsiteListings tenantId={tenantId} site={site} onChange={refresh} /> : null}
          {open === 'settings' ? <WebsiteSettings tenantId={tenantId} site={site} onSaved={() => { setOpen(null); refresh(); }} /> : null}
          {open === 'import' ? (
            <ImportForm
              busy={act.isPending}
              onStart={(quantity) =>
                act.mutate(async () => {
                  await importProducts(tenantId, { id: site.id, quantity });
                  setOpen(null);
                })
              }
            />
          ) : null}
          {site.import ? <ImportProgress at={site.import} /> : null}
        </>
      )}

      <p className="mt-4 border-t border-line pt-3 text-xs leading-relaxed text-muted">{LIMITS[site.kind]}</p>
      <div className="mt-2 flex gap-4">
        {!broken ? (
          <button
            type="button"
            disabled={act.isPending}
            onClick={() => act.mutate(async () => { await checkWebsite(tenantId, site.id); return 'It’s working'; })}
            className="text-xs font-semibold text-green"
          >
            Check it now
          </button>
        ) : null}
        <button
          type="button"
          disabled={act.isPending}
          onClick={() => {
            if (!confirm(`Disconnect ${site.name}? What is on it stays there, but stops being updated.`)) return;
            act.mutate(async () => {
              const { note } = await disconnectWebsite(tenantId, site.id);
              return note ? `Disconnected. ${note}` : 'Disconnected';
            });
          }}
          className="text-xs font-semibold text-red"
        >
          Disconnect
        </button>
      </div>
    </section>
  );
}

function ImportForm({ busy, onStart }) {
  const [quantity, setQuantity] = useState('1');
  const ok = /^[1-9]\d{0,3}$/.test(quantity.trim());
  return (
    <form
      className="mt-4 rounded-lg border border-line p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onStart(Number(quantity));
      }}
    >
      <p className="text-sm text-ink">Each product on your website becomes a listing here, tied to it. Anything you already have with the same name and price is tied, not added twice.</p>
      <Field label="Where your website doesn’t count stock, how many do you have of each?">
        <input value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="numeric" maxLength={4} className={`${INPUT} max-w-24`} />
      </Field>
      <button type="submit" disabled={busy || !ok} className={`${MAIN} mt-3`}>{busy ? 'Starting…' : 'Bring them in'}</button>
    </form>
  );
}

function ImportProgress({ at }) {
  if (!at.done) {
    return <p role="status" className="mt-3 text-xs text-muted">Bringing in products{at.total ? `: ${Math.min(at.seen, at.total)} of ${at.total} done` : ''}. You can leave this page.</p>;
  }
  const said = [
    `${at.added} added`,
    at.linked ? `${at.linked} already here` : null,
    at.drafts ? `${at.drafts} saved as draft${at.drafts === 1 ? '' : 's'} to finish` : null,
  ].filter(Boolean).join(' · ');
  return (
    <p className="mt-3 text-xs text-muted">
      Products brought in: {said}.
      {at.others ? ` ${at.others} with choices like size weren’t brought in: list those here yourself.` : ''}
    </p>
  );
}
