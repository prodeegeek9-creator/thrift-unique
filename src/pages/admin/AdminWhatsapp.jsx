import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { addWhatsappNumber, changeWhatsappNumber, fetchWhatsapp, fetchWhatsappNumber, saveWhatsappSettings } from '../../lib/admin.js';
import { dateTime } from '../../lib/time.js';
import { Box, FIELD } from './form.jsx';

// Vendwyze's own WhatsApp numbers: the one stores message, the spares, and who
// hears about it when something stops working.

const KEY = ['admin', 'whatsapp'];
const STATUS = {
  WORKING: ['Working', 'bg-green-lt text-green'],
  SCAN_QR_CODE: ['Waiting for a scan', 'bg-amber-lt text-amber'],
  STARTING: ['Starting', 'bg-amber-lt text-amber'],
  MISSING: ['Not linked', 'bg-surface-2 text-muted'],
  FAILED: ['Disconnected', 'bg-red-lt text-red'],
  STOPPED: ['Stopped', 'bg-red-lt text-red'],
};

export default function AdminWhatsapp({ operator }) {
  const owner = operator?.level === 'owner';
  const qc = useQueryClient();
  const toast = useToast();
  const [linking, setLinking] = useState(null);
  const { data, isLoading, error } = useQuery({ queryKey: KEY, queryFn: fetchWhatsapp, refetchInterval: 60_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: KEY });

  const change = useMutation({
    mutationFn: ({ session, action }) => changeWhatsappNumber(session, action),
    onSuccess: (_, { session, action }) => {
      if (action === 'link') setLinking(session);
      else toast(action === 'use' ? 'Stores now use this number' : 'Number removed', 'success');
      refresh();
    },
    onError: (e) => toast(e.message, 'error'),
  });

  if (isLoading) return <LoadingRows rows={4} />;
  if (error) return <p className="card p-4 text-sm text-red">{error.message}</p>;

  const act = (session, action, ask) => () => (!ask || window.confirm(ask)) && change.mutate({ session, action });

  return (
    <>
      <PageHeader title="WhatsApp" subtitle="The numbers stores message, and what is not working." />

      {data.server !== 'ok' ? (
        <p className="mb-4 rounded-card border border-red/30 bg-red-lt p-4 text-sm text-red">
          {data.server === 'not_configured' ? 'The WhatsApp server is not set up on this site.' : 'The WhatsApp server is not answering, so nothing can be sent or linked until it does.'}
        </p>
      ) : null}
      {!data.ai ? (
        <p className="mb-4 rounded-card border border-amber/30 bg-amber-lt p-4 text-sm text-amber">
          There is no OpenAI key, so AI listings are off and stores are asked for each detail instead. Add OPENAI_API_KEY to the Worker's secrets in Cloudflare.
        </p>
      ) : null}

      <section className="card mb-4">
        <h2 className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">Not working now ({data.down.length})</h2>
        {data.down.length ? (
          <ul className="divide-y divide-line">
            {data.down.map((d) => (
              <li key={d.key} className="px-4 py-3 text-sm text-ink">
                {d.store ? <Link to={`/admin/tenants/${d.store}`} className="font-medium text-green">{d.what}</Link> : <strong>{d.what}</strong>}
                <p className="break-words text-xs text-muted">
                  {[d.detail, `since ${dateTime(d.since)}`, d.told ? 'alert sent' : null].filter(Boolean).join(' · ')}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-muted">Everything is working. This is checked every 5 minutes.</p>
        )}
      </section>

      <section className="card mb-4">
        <h2 className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">Vendwyze's numbers</h2>
        <ul className="divide-y divide-line">
          {data.numbers.map((n) => {
            const [label, tone] = STATUS[n.status] ?? ['Unknown', 'bg-surface-2 text-muted'];
            return (
              <li key={n.session} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-ink">{n.label}</span>
                  {n.active ? <span className="rounded-pill bg-gold/20 px-2 py-0.5 text-[11px] font-semibold text-ink">In use</span> : null}
                  <span className={`rounded-pill px-2 py-0.5 text-[11px] font-medium ${tone}`}>{label}</span>
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  {[
                    n.phone ? `+${n.phone}` : 'No number yet',
                    n.last_message_at ? `last message ${dateTime(n.last_message_at)}` : null,
                    n.cold_sent_today ? `${n.cold_sent_today} first messages sent today` : null,
                  ].filter(Boolean).join(' · ')}
                </p>
                {owner ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Small disabled={change.isPending} onClick={act(n.session, 'link', n.status === 'WORKING' ? 'Refresh this connection? It is offline for a few seconds.' : null)}>
                      {n.status === 'WORKING' ? 'Refresh connection' : n.status === 'MISSING' && !n.phone ? 'Link' : 'Link again'}
                    </Small>
                    {!n.active ? (
                      <>
                        <Small
                          disabled={change.isPending || n.status !== 'WORKING'}
                          onClick={act(n.session, 'use', `Move every store to ${n.label}? The website's WhatsApp buttons change to it straight away.`)}
                        >
                          Use this number
                        </Small>
                        <Small disabled={change.isPending} onClick={act(n.session, 'remove', `Remove ${n.label}? It is logged out of WhatsApp here.`)}>
                          Remove
                        </Small>
                      </>
                    ) : null}
                  </div>
                ) : null}
                {linking === n.session ? <LinkByQr session={n.session} onDone={() => { setLinking(null); refresh(); }} /> : null}
              </li>
            );
          })}
        </ul>
        {owner ? <AddNumber onAdded={refresh} /> : null}
      </section>

      <Settings settings={data.settings} owner={owner} onSaved={refresh} />
    </>
  );
}

const Small = (props) => (
  <button type="button" {...props} className="rounded-pill border border-line px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-2 disabled:opacity-50" />
);

// The QR changes every few seconds, so it is asked for again until it is used.
function LinkByQr({ session, onDone }) {
  const toast = useToast();
  const { data, error } = useQuery({
    queryKey: [...KEY, session],
    queryFn: () => fetchWhatsappNumber(session),
    refetchInterval: 4_000,
    gcTime: 0,
  });
  const working = data?.status === 'WORKING';
  useEffect(() => {
    if (!working) return;
    toast('Number linked', 'success');
    onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working]);

  return (
    <div className="mt-3 flex flex-col items-center gap-2 rounded-card bg-surface-2 p-4 text-center text-xs text-muted">
      {data?.qr ? (
        <>
          <img src={data.qr} alt="QR code to link this number" className="h-52 w-52 rounded-lg bg-white p-2" />
          <p>On the phone with this number: WhatsApp, Linked devices, Link a device, then scan. The code stops after about a minute.</p>
        </>
      ) : (
        <p>
          {error?.message ??
            (data?.unreachable ? 'The WhatsApp server is not answering.' : data?.status === 'FAILED' ? 'The code ran out. Press Link again.' : 'Getting the code. This takes a few seconds.')}
        </p>
      )}
      <Small onClick={onDone}>Close</Small>
    </div>
  );
}

function AddNumber({ onAdded }) {
  const toast = useToast();
  const [label, setLabel] = useState('');
  const add = useMutation({
    mutationFn: () => addWhatsappNumber(label),
    onSuccess: () => {
      setLabel('');
      toast('Added. Now link it.', 'success');
      onAdded();
    },
    onError: (e) => toast(e.message, 'error'),
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
      className="border-t border-line px-4 py-3"
    >
      <p className="text-xs text-muted">Keep a spare linked and ready. If the one in use is banned, moving to the spare takes one press.</p>
      <div className="mt-2 flex gap-2">
        <input value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} placeholder="Spare SIM" aria-label="Name for the new number" className={`${FIELD} min-w-0 flex-1`} />
        <button type="submit" disabled={add.isPending || !label.trim()} className="shrink-0 rounded-pill bg-green px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">
          Add a spare
        </button>
      </div>
    </form>
  );
}

function Settings({ settings, owner, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({ alert_phone: settings.alert_phone ? `+${settings.alert_phone}` : '', cold_daily_cap: String(settings.cold_daily_cap ?? 20) });
  const save = useMutation({
    mutationFn: () => saveWhatsappSettings(form),
    onSuccess: () => {
      toast('Saved', 'success');
      onSaved();
    },
    onError: (e) => toast(e.message, 'error'),
  });
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
      className="card p-4"
    >
      <h2 className="text-sm font-semibold text-ink">Alerts and limits</h2>
      <fieldset disabled={!owner}>
        <Box
          label="Your WhatsApp number for alerts"
          hint="Told when a Vendwyze number, the WhatsApp server or the AI has been down for 10 minutes. It is sent from a Vendwyze number that still works, so it needs a spare."
        >
          <input inputMode="tel" value={form.alert_phone} onChange={set('alert_phone')} placeholder="0803 123 4567" className={FIELD} />
        </Box>
        <p className="mt-2 text-[11px] text-muted">
          {settings.webhook
            ? 'Alerts also go to the address in ALERT_WEBHOOK_URL.'
            : 'For alerts that work even when every number is down, set ALERT_WEBHOOK_URL in Cloudflare to a webhook that emails you.'}
        </p>
        <Box label="First messages a day, for each number" hint="Messages to people who have never written to that number. These are what gets numbers banned, so keep it low.">
          <input inputMode="numeric" value={form.cold_daily_cap} onChange={set('cold_daily_cap')} className={FIELD} />
        </Box>
        {owner ? (
          <button type="submit" disabled={save.isPending} className="mt-4 rounded-pill bg-green px-6 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
        ) : null}
      </fieldset>
    </form>
  );
}
