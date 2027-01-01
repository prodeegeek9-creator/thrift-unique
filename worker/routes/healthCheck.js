import { require_ } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { chatId, listSessions, sendText } from '../lib/waha.js';
import { checkKey } from '../lib/ai.js';
import { markDown, markUp } from '../lib/health.js';
import { platformNumbers } from '../lib/activeNumber.js';

// Every five minutes: is each WhatsApp number still linked, and does the AI
// answer? A number that logs itself out says nothing, so somebody has to ask.
//
// Something down for ten minutes is told to somebody, once:
//   Vendwyze's own number or the AI   the alert phone (from another working
//     number of ours) and ALERT_WEBHOOK_URL, besides the console's banner.
//   a store's number                  the store's owner, from ours.
// What was told about is also told about when it comes back.

const WAIT_MS = 10 * 60_000;
// Our own status for "WAHA doesn't answer", kept apart from a number's.
const SERVER = 'whatsapp-server';

export const healthKey = (session) => `whatsapp:${session}`;

export async function checkHealth(env, { now = new Date() } = {}) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const out = { down: 0, told: 0, back: 0 };
  const back = [];
  const up = async (key) => {
    const was = await markUp(cfg, key);
    if (was?.alerted_at) back.push(was);
  };

  let sessions = null;
  const stores = await db(cfg).select(
    'tenants',
    'waha_session=not.is.null&status=eq.active&select=id,name,waha_session,waha_status,whatsapp_number,billing_status'
  );
  if (cfg.wahaUrl) {
    try {
      sessions = await listSessions(cfg);
      await up(SERVER);
    } catch (err) {
      // Every number is out of reach at once. One problem, told once.
      await markDown(cfg, SERVER, String(err?.message ?? err));
    }
  }

  if (sessions) {
    const statusOf = (name) => sessions.find((s) => s.name === name)?.status ?? 'MISSING';
    const see = async (session, tenantId = null) => {
      const status = statusOf(session);
      if (status === 'WORKING') return up(healthKey(session));
      return markDown(cfg, healthKey(session), status, { tenantId });
    };
    // A spare that was never linked isn't down yet.
    for (const n of platformNumbers()) if (n.phone || n.active) await see(n.session);
    for (const t of stores) {
      await see(t.waha_session, t.id);
      // The webhook that should have said so can be the thing that is missing.
      const status = statusOf(t.waha_session);
      if (status !== t.waha_status && status !== 'MISSING') {
        await db(cfg).update('tenants', `id=eq.${t.id}`, { waha_status: status }, { returning: false });
      }
    }
  }

  const ai = await db(cfg).one('service_health', 'key=eq.openai&ok=eq.false&select=key');
  if (ai && cfg.openaiKey) await checkKey(cfg).then(() => up('openai'), () => {});

  const known = await db(cfg).select('service_health', 'ok=eq.false&select=key,tenant_id,detail,down_since,alerted_at');
  // Of a store that has since unlinked or closed: nobody is waiting for it.
  const gone = known.filter((d) => d.tenant_id && !stores.some((t) => t.id === d.tenant_id && d.key === healthKey(t.waha_session)));
  for (const d of gone) await db(cfg).del('service_health', `key=eq.${encodeURIComponent(d.key)}`);
  const down = known.filter((d) => !gone.includes(d));
  out.down = down.length;
  const working = platformNumbers().filter((n) => !down.some((d) => d.key === healthKey(n.session)));
  const sender = sessions ? working.find((n) => n.active) ?? working[0] : null;

  const due = down.filter((d) => !d.alerted_at && now - new Date(d.down_since) >= WAIT_MS);
  for (const d of due) {
    if (await tell(cfg, { row: d, store: stores.find((t) => t.id === d.tenant_id), sender })) {
      await db(cfg).update('service_health', `key=eq.${encodeURIComponent(d.key)}`, { alerted_at: now.toISOString() }, { returning: false });
      out.told += 1;
    }
  }
  for (const row of back) {
    await tell(cfg, { row, store: stores.find((t) => t.id === row.tenant_id), sender, back: true });
    out.back += 1;
  }
  return out.down || out.told || out.back ? out : null;
}

// Words for the console and for the alerts.
export function describe(key) {
  if (key === SERVER) return 'The WhatsApp server';
  if (key === 'openai') return 'The AI (OpenAI)';
  const session = key.replace(/^whatsapp:/, '');
  const number = platformNumbers().find((n) => n.session === session);
  return number ? `Vendwyze's WhatsApp number “${number.label}”` : `WhatsApp for ${session}`;
}

// True once somebody has been told, or there is nobody to tell.
async function tell(cfg, { row, store, sender, back = false }) {
  const origin = cfg.publicOrigin ?? '';
  if (row.tenant_id) {
    // A store paused, closed or without a number has nobody waiting for it.
    if (!store?.whatsapp_number || store.billing_status === 'paused') return true;
    // Later, when a number of ours works again.
    if (!sender) return false;
    const text = back
      ? `✅ *${store.name}*'s WhatsApp is linked again.`
      : `⚠️ *${store.name}*'s WhatsApp has disconnected from Vendwyze, so new items aren't posted to your Status and buyers can't order in chat.\n\nLink it again here:\n${origin}/dashboard/channels\n\nYour store page, orders and dashboard still work.`;
    return send(cfg, sender.session, store.whatsapp_number, text);
  }

  const what = describe(row.key);
  const title = back ? `${what} is working again` : `${what} is down`;
  const text = back
    ? `${title}.`
    : `${title}${row.detail ? ` (${row.detail})` : ''}, since ${new Date(row.down_since).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}.\n\n${origin}/admin/whatsapp`;
  const settings = await db(cfg).one('whatsapp_settings', 'select=alert_phone');
  const told = await Promise.all([
    settings?.alert_phone && sender ? send(cfg, sender.session, settings.alert_phone, `${back ? '✅' : '🚨'} ${text}`) : false,
    cfg.alertWebhookUrl ? post(cfg.alertWebhookUrl, { title, text }) : false,
  ]);
  return told.some(Boolean);
}

async function send(cfg, session, phone, text) {
  try {
    await sendText(cfg, session, chatId(phone), text);
    return true;
  } catch (err) {
    console.error('alert not sent:', err?.message ?? err);
    return false;
  }
}

async function post(url, body) {
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    // Without the address, which is a secret.
    console.error('alert webhook failed');
    return false;
  }
}
