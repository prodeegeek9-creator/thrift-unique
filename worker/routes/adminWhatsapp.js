import { db, SupabaseError } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { audit } from '../lib/operator.js';
import { normalizeNumber } from '../lib/phone.js';
import { loadPlatformNumbers } from '../lib/platformNumbers.js';
import { createPlatformSession, deleteSession, getQR, getSession, listSessions, openForLinking, phoneFromChatId, updatePlatformSession, WahaError } from '../lib/waha.js';
import { describe, healthKey } from './healthCheck.js';

// Vendwyze's own WhatsApp numbers, in the console: which one stores message,
// the spares, linking them, and who hears when something goes down.
// routes/admin.js has already checked who is asking, and that a POST comes
// from an owner.

const MAX_NUMBERS = 5;
const bad = (error, status = 400) => json({ error }, status);
const find = (cfg, session) =>
  db(cfg).one('platform_numbers', `session=eq.${encodeURIComponent(session)}&select=session,label,phone,active`);

export async function whatsappOverview(cfg) {
  const [numbers, settings, down, pace, activity, live] = await Promise.all([
    loadPlatformNumbers(cfg, { fresh: true }),
    db(cfg).one('whatsapp_settings', 'select=alert_phone,cold_daily_cap'),
    db(cfg).select('service_health', 'ok=eq.false&select=key,tenant_id,detail,down_since,alerted_at&order=down_since.asc'),
    db(cfg).select('whatsapp_pace', 'select=session,cold_day,cold_sent'),
    db(cfg).select('webhook_activity', 'select=session,last_message_at'),
    cfg.wahaUrl ? listSessions(cfg).catch(() => null) : null,
  ]);
  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10); // Lagos
  const stores = down.some((d) => d.tenant_id)
    ? await db(cfg).select('tenants', `id=in.(${down.filter((d) => d.tenant_id).map((d) => d.tenant_id).join(',')})&select=id,name`)
    : [];
  return json({
    server: cfg.wahaUrl ? (live ? 'ok' : 'unreachable') : 'not_configured',
    numbers: numbers.map((n) => {
      const sent = pace.find((p) => p.session === n.session);
      return {
        ...n,
        status: live ? live.find((s) => s.name === n.session)?.status ?? 'MISSING' : null,
        last_message_at: activity.find((a) => a.session === n.session)?.last_message_at ?? null,
        cold_sent_today: sent?.cold_day === today ? sent.cold_sent : 0,
      };
    }),
    down: down.map((d) => ({
      key: d.key,
      what: d.tenant_id ? `${stores.find((s) => s.id === d.tenant_id)?.name ?? 'A store'}'s WhatsApp` : describe(d.key),
      store: d.tenant_id,
      detail: d.detail,
      since: d.down_since,
      told: Boolean(d.alerted_at),
    })),
    settings: { ...settings, webhook: Boolean(cfg.alertWebhookUrl) },
    ai: Boolean(cfg.openaiKey),
  });
}

// { label } → a new spare, ready to link.
export async function addNumber(request, cfg, op) {
  const body = await request.json().catch(() => ({}));
  const label = String(body?.label ?? '').trim().replace(/\s+/g, ' ');
  if (!label || label.length > 60) return bad('Give the number a name, e.g. Spare SIM.');
  const numbers = await loadPlatformNumbers(cfg, { fresh: true });
  if (numbers.length >= MAX_NUMBERS) return bad(`Up to ${MAX_NUMBERS} numbers. Remove one first.`, 409);
  const session = `ut-spare-${crypto.randomUUID().slice(0, 8)}`;
  await db(cfg).insert('platform_numbers', { session, label, active: false }, { returning: false });
  await audit(cfg, op.userId, 'whatsapp.number_added', { subject: session, detail: { label } });
  await loadPlatformNumbers(cfg, { fresh: true });
  return json({ ok: true, session });
}

export async function linkNumber(cfg, op, session) {
  if (!cfg.wahaUrl || !cfg.wahaWebhookSecret || !cfg.publicOrigin) return bad('The WhatsApp server is not set up on this site.', 503);
  if (!(await find(cfg, session))) return bad('No such number', 404);
  try {
    const hook = { webhookUrl: `${cfg.publicOrigin}/api/waha/webhook`, secret: cfg.wahaWebhookSecret };
    if ((await getSession(cfg, session))?.status === 'WORKING') await updatePlatformSession(cfg, session, hook);
    else await openForLinking(cfg, session, () => createPlatformSession(cfg, session, hook));
  } catch (err) {
    console.error('platform link failed:', err?.message ?? err);
    return bad('Could not reach WhatsApp. Try again shortly.', 502);
  }
  await audit(cfg, op.userId, 'whatsapp.number_linking', { subject: session });
  return json({ ok: true });
}

// Polled while linking: the QR, then the number that scanned it. The QR makes
// whoever scans it Vendwyze's number, so only owners are shown it.
export async function numberStatus(cfg, op, session) {
  const row = await find(cfg, session);
  if (!row) return bad('No such number', 404);
  let live;
  try {
    live = cfg.wahaUrl ? await getSession(cfg, session) : null;
  } catch {
    return json({ status: null, qr: null, phone: row.phone, unreachable: true });
  }
  const status = live?.status ?? 'MISSING';
  let { phone } = row;
  const linked = status === 'WORKING' ? phoneFromChatId(live.me?.id) : null;
  if (linked && linked !== phone) {
    phone = linked;
    await db(cfg).update('platform_numbers', `session=eq.${encodeURIComponent(session)}`, { phone }, { returning: false });
    await loadPlatformNumbers(cfg, { fresh: true });
  }
  const qr = status === 'SCAN_QR_CODE' && op.level === 'owner' ? await getQR(cfg, session).catch(() => null) : null;
  return json({ status, qr, phone });
}

// Stores message this one from now on.
export async function useNumber(cfg, op, session) {
  const row = await find(cfg, session);
  if (!row) return bad('No such number', 404);
  if (row.active) return json({ ok: true });
  const live = cfg.wahaUrl ? await getSession(cfg, session).catch(() => null) : null;
  if (live?.status !== 'WORKING' || !row.phone) return bad('Link this number first. It has to be working before stores can use it.', 409);
  const before = (await loadPlatformNumbers(cfg, { fresh: true })).find((n) => n.active);
  await db(cfg).rpc('use_platform_number', { p_session: session });
  await loadPlatformNumbers(cfg, { fresh: true });
  await audit(cfg, op.userId, 'whatsapp.number_switched', { subject: session, detail: { from: before?.session ?? null } });
  return json({ ok: true });
}

export async function removeNumber(cfg, op, session) {
  const row = await find(cfg, session);
  if (!row) return bad('No such number', 404);
  if (row.active) return bad('Stores are using this number. Move to another one first.', 409);
  if (cfg.wahaUrl) {
    try {
      await deleteSession(cfg, session);
    } catch (err) {
      // Never linked: nothing to log out.
      if (!(err instanceof WahaError) || err.status !== 404) return bad('Could not reach WhatsApp to log the number out. Try again shortly.', 502);
    }
  }
  await db(cfg).del('platform_numbers', `session=eq.${encodeURIComponent(session)}&active=eq.false`);
  await db(cfg).del('service_health', `key=eq.${encodeURIComponent(healthKey(session))}`);
  await loadPlatformNumbers(cfg, { fresh: true });
  await audit(cfg, op.userId, 'whatsapp.number_removed', { subject: session, detail: { label: row.label } });
  return json({ ok: true });
}

// { alert_phone, cold_daily_cap }
export async function saveWhatsappSettings(request, cfg, op) {
  const body = await request.json().catch(() => ({}));
  const typed = String(body?.alert_phone ?? '').trim();
  const phone = typed ? normalizeNumber(typed) : null;
  if (typed && !phone) return bad('Enter the alert number like 0803 123 4567.');
  const numbers = await loadPlatformNumbers(cfg, { fresh: true });
  if (phone && numbers.some((n) => n.phone === phone)) return bad("Use a different number: one of Vendwyze's own can't tell you it is down.");
  const cap = Number(body?.cold_daily_cap);
  if (!Number.isInteger(cap) || cap < 0 || cap > 1000) return bad('The daily limit must be a whole number up to 1,000.');
  try {
    await db(cfg).update('whatsapp_settings', 'only_row=eq.true', { alert_phone: phone, cold_daily_cap: cap }, { returning: false });
  } catch (err) {
    if (err instanceof SupabaseError) return bad('That could not be saved.');
    throw err;
  }
  await audit(cfg, op.userId, 'whatsapp.settings', { detail: { alert_phone_set: Boolean(phone), cold_daily_cap: cap } });
  return json({ ok: true });
}
