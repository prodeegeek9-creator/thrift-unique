import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Icon from './ui/Icon.jsx';
import { useTenant } from '../lib/TenantContext.jsx';
import { useToast } from '../lib/ToastContext.jsx';
import {
  fetchWhatsappSession,
  linkWhatsapp,
  requestPairingCode,
  unlinkWhatsapp,
  SESSION_COPY,
  QR_POLL_MS,
} from '../lib/waha.js';

// Linking the store's own WhatsApp, by scanning a QR code once.
//
// This is the only channel a seller connects without an OAuth screen, and the
// only one that has to keep working afterwards without anybody watching: a
// phone that gets unlinked from WhatsApp's own Linked Devices list takes the
// session down silently, and the first symptom is listings quietly not
// reaching anybody's Status. So this panel shows live state rather than a
// stored boolean.

// How long STARTING may last without a QR before the panel calls it stuck.
const STALL_MS = 60_000;

const UNREACHABLE_COPY = {
  label: 'Server not answering',
  tone: 'bad',
  body: 'We cannot reach our WhatsApp server just now.',
};

const STALLED_COPY = {
  label: 'Stuck',
  tone: 'bad',
  body: 'Your session did not finish starting.',
};

const TONE = {
  good: 'bg-green-lt text-green',
  pending: 'bg-amber-lt text-amber',
  bad: 'bg-red-lt text-red',
  idle: 'bg-surface-2 text-muted',
};

export default function WhatsappLink() {
  const { tenant, role } = useTenant();
  const qc = useQueryClient();
  const toast = useToast();

  const tenantId = tenant?.id;
  const isOwner = role === 'owner';

  // After "Link again", WAHA takes a few seconds to go from the old FAILED to
  // STARTING and then to a QR. Reading the old status once must not end the
  // polling, or the code never appears: keep asking until this time.
  const [waitUntil, setWaitUntil] = useState(0);

  const { data, isLoading } = useQuery({
    queryKey: ['tenant', tenantId, 'whatsapp-session'],
    queryFn: () => fetchWhatsappSession(tenantId),
    enabled: Boolean(tenantId),
    // Only while there is a code on screen. WAHA rotates it every twenty
    // seconds or so, and a stale QR fails to scan with no explanation — which
    // reads as broken rather than as "wait a moment".
    refetchInterval: (query) =>
      ['SCAN_QR_CODE', 'STARTING'].includes(query.state.data?.status) || Date.now() < waitUntil
        ? QR_POLL_MS
        : false,
  });

  const link = useMutation({
    mutationFn: () => linkWhatsapp(tenantId),
    onSuccess: () => {
      setWaitUntil(Date.now() + 90_000);
      qc.invalidateQueries({ queryKey: ['tenant', tenantId, 'whatsapp-session'] });
    },
    onError: (e) => toast(e.message, 'error'),
  });

  const unlink = useMutation({
    mutationFn: () => unlinkWhatsapp(tenantId),
    onSuccess: () => {
      toast('WhatsApp unlinked', 'success');
      qc.invalidateQueries({ queryKey: ['tenant', tenantId, 'whatsapp-session'] });
    },
    onError: (e) => toast(e.message, 'error'),
  });

  // The other way to link: a code typed into WhatsApp instead of a QR scanned.
  // Starts as the store's own number, which is the one being linked.
  const [phone, setPhone] = useState(tenant?.whatsapp_number ? `+${tenant.whatsapp_number}` : '');
  const [pairCode, setPairCode] = useState(null);
  const getCode = useMutation({
    mutationFn: () => requestPairingCode(tenantId, phone),
    onSuccess: (r) => setPairCode(r.code),
    onError: (e) => {
      setPairCode(null);
      toast(e.message, 'error');
    },
  });

  const status = data?.status ?? null;
  // WAHA did not answer: the status shown is only the last one we saved, so
  // it must not pin the panel on "Starting…" with no way forward.
  const unreachable = Boolean(data?.unreachable);

  // A session that sits in STARTING without ever producing a QR is stuck, not
  // slow: WAHA normally has a code within seconds. Once it has been a minute,
  // say so and offer Link again (which rebuilds the session server-side).
  const [startingSince, setStartingSince] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (status === 'STARTING' && !data?.qr) setStartingSince((t) => t ?? Date.now());
    else setStartingSince(null);
  }, [status, data?.qr]);
  useEffect(() => {
    if (!startingSince) return undefined;
    const id = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(id);
  }, [startingSince]);
  const stalled = !unreachable && Boolean(startingSince) && now - startingSince > STALL_MS && Date.now() > waitUntil;

  const pairing = !unreachable && !stalled && (status === 'SCAN_QR_CODE' || status === 'STARTING');
  // Tapped Link, and no code to show yet.
  const gettingCode = !unreachable && Date.now() < waitUntil && !data?.qr && status !== 'WORKING';
  const copy = (unreachable && UNREACHABLE_COPY) || (stalled && STALLED_COPY) || SESSION_COPY[status] || {
    label: 'Not linked',
    tone: 'idle',
    body: 'Link your WhatsApp and every item you list goes straight to your Status.',
  };

  return (
    <section className="card p-4">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-ink">
          <Icon name="whatsapp" className="h-4 w-4" />
        </span>

        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-ink">Your WhatsApp</h2>
          {/* Which store and number this is. Someone with two stores should not
              have to guess which one they are about to relink. */}
          {tenant?.name ? (
            <p className="mt-0.5 text-[11px] font-medium text-ink">
              {tenant.name}
              {tenant.whatsapp_number ? ` · +${tenant.whatsapp_number}` : ''}
            </p>
          ) : null}
          <p className="mt-0.5 text-xs leading-relaxed text-muted">{copy.body}</p>
        </div>

        <span className={`shrink-0 rounded-pill px-2 py-1 text-[11px] font-medium ${TONE[copy.tone]}`}>
          {isLoading ? 'Checking…' : copy.label}
        </span>
      </div>

      {/* Before they link, not after: the risk is to their own number. */}
      {isOwner && status !== 'WORKING' ? (
        <div className="mt-3 rounded-lg border border-amber/30 bg-amber-lt p-3 text-[11px] leading-relaxed text-ink">
          <p className="font-semibold">Before you link this number</p>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            <li>Vendwyze connects the way WhatsApp Web does. WhatsApp doesn't officially support this, and it can restrict or ban a number that is linked.</li>
            <li>We send slowly to keep that risk low, but we can't remove it. If you can, link a number you use only for your business, and back up your chats first.</li>
            <li>You don't have to link. Without it you can still list on WhatsApp, sell from your store page and manage orders here. Linking adds Status posts and orders inside your own chats.</li>
          </ul>
        </div>
      ) : null}

      {/* WAHA answered nothing at all. Worth its own line: the difference
          between "your WhatsApp is disconnected" and "we cannot see your
          WhatsApp right now" is the difference between the seller acting and
          the seller waiting. */}
      {unreachable ? (
        <p className="mt-3 flex gap-2 rounded-lg bg-amber-lt p-3 text-[11px] leading-relaxed text-amber">
          <Icon name="disputes" className="mt-px h-3.5 w-3.5 shrink-0" />
          Our WhatsApp server is not answering right now, so no QR code can be made. Your phone is
          not the problem. Try Link again in a few minutes; if it keeps happening, the server needs
          restarting.
        </p>
      ) : null}

      {stalled ? (
        <p className="mt-3 flex gap-2 rounded-lg bg-amber-lt p-3 text-[11px] leading-relaxed text-amber">
          <Icon name="disputes" className="mt-px h-3.5 w-3.5 shrink-0" />
          WhatsApp has been starting for over a minute without giving a QR code, so it is stuck.
          Tap Link again to start it fresh.
        </p>
      ) : null}

      {gettingCode ? (
        <p className="mt-4 rounded-card bg-surface-2 p-4 text-center text-xs leading-relaxed text-muted">
          Getting your QR code… this takes a few seconds. Have the phone ready: the code stays for
          about a minute.
        </p>
      ) : null}

      {data?.qr ? (
        <div className="mt-4 flex flex-col items-center gap-2 rounded-card bg-surface-2 p-4">
          <img
            src={data.qr}
            alt="QR code to link WhatsApp"
            className="h-44 w-44 rounded-lg bg-white p-2"
          />
          <p className="text-center text-[11px] leading-relaxed text-muted">
            The code refreshes every few seconds and stops after about a minute. If it runs out,
            tap Link again.
          </p>
        </div>
      ) : null}

      {/* Link with a phone number instead of the QR, while the session is waiting. */}
      {isOwner && status === 'SCAN_QR_CODE' ? (
        <div className="mt-3 rounded-card bg-surface-2 p-4">
          <p className="text-xs font-semibold text-ink">Or link with a phone number</p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
            For when this screen is on the phone you are linking. Enter the WhatsApp number, get a
            code, then on that phone open WhatsApp → Linked devices → Link a device → Link with
            phone number instead, and type the code.
          </p>
          <div className="mt-2 flex gap-2">
            <input
              type="tel"
              inputMode="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="0803 123 4567"
              aria-label="WhatsApp number to link"
              className="min-w-0 flex-1 rounded-lg border border-line bg-white px-3 py-1.5 text-xs text-ink"
            />
            <button
              type="button"
              onClick={() => getCode.mutate()}
              disabled={getCode.isPending || !phone.trim()}
              className="rounded-pill bg-green px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {getCode.isPending ? 'Getting…' : pairCode ? 'New code' : 'Get code'}
            </button>
          </div>
          {pairCode ? (
            <div className="mt-3 text-center">
              <p className="select-all font-mono text-2xl font-semibold tracking-widest text-ink">
                {pairCode}
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-muted">
                Type this into WhatsApp within a minute or so. If it is refused, tap New code.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {isOwner ? (
        <div className="mt-4 flex gap-2">
          {status === 'WORKING' ? (
            <button
              type="button"
              onClick={() => unlink.mutate()}
              disabled={unlink.isPending}
              className="rounded-pill border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
            >
              {unlink.isPending ? 'Unlinking…' : 'Unlink'}
            </button>
          ) : pairing ? (
            // The QR is the call to action while one is on screen, so the
            // primary button would be competing with it. What is actually
            // needed here is an escape hatch for a pairing that has stalled.
            <button
              type="button"
              onClick={() => unlink.mutate()}
              disabled={unlink.isPending}
              className="rounded-pill border border-line px-3 py-1.5 text-xs font-medium text-muted hover:bg-surface-2 disabled:opacity-50"
            >
              {unlink.isPending ? 'Stopping…' : 'Start over'}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => link.mutate()}
                disabled={link.isPending}
                className="rounded-pill bg-green px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                {link.isPending ? 'Starting…' : status ? 'Link again' : 'Link WhatsApp'}
              </button>
              {/* A failed link that keeps failing needs a clean slate, not another try. */}
              {status ? (
                <button
                  type="button"
                  onClick={() => unlink.mutate()}
                  disabled={unlink.isPending}
                  className="rounded-pill border border-line px-3 py-1.5 text-xs font-medium text-muted hover:bg-surface-2 disabled:opacity-50"
                >
                  {unlink.isPending ? 'Clearing…' : 'Start over'}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : (
        // Not an upsell — no plan fixes this, only the store owner can.
        <p className="mt-4 text-[11px] text-muted">
          Only the store owner can link or unlink WhatsApp.
        </p>
      )}
    </section>
  );
}
