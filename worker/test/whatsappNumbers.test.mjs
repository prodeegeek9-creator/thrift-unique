import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { usePlatformNumbers } from '../lib/platformNumbers.js';
import { sendSlot } from '../lib/waha.js';
import { config } from '../lib/env.js';
import { checkHealth } from '../routes/healthCheck.js';
import { env, installFetch, makeFakeSupabase } from './fake-supabase.mjs';

// Vendwyze's own WhatsApp numbers: how fast they send, what happens when one
// goes down, and moving to a spare.

const MAIN = { session: 'ut-platform', label: 'Main number', phone: '2348154765611', active: true, created_at: '2027-01-01T00:00:00Z' };
const SPARE = { session: 'ut-spare-abc', label: 'Spare', phone: '2348154765612', active: false, created_at: '2027-01-02T00:00:00Z' };
const STORE = '11111111-1111-4111-8111-111111111111';
const ENV = { WAHA_URL: 'https://waha.test', WAHA_API_KEY: 'k', WAHA_WEBHOOK_SECRET: 's', PUBLIC_ORIGIN: 'https://vendwyze.test' };
const TOKENS = { 'owner-token': { id: 'op-1', email: 'op@vendwyze.test' }, 'support-token': { id: 'op-2', email: 'help@vendwyze.test' } };

function setup({ sessions = {}, numbers = [MAIN, SPARE], seed = {}, rpcs = {}, unreachable = false, extra = {} } = {}) {
  const supabase = makeFakeSupabase({
    platform_numbers: numbers,
    platform_admins: [{ user_id: 'op-1', level: 'owner' }, { user_id: 'op-2', level: 'support' }],
    whatsapp_settings: [{ only_row: true, alert_phone: '2348000000009', cold_daily_cap: 20 }],
    ...seed,
  }, { rpcs });
  const sent = [];
  const created = [];
  const waha = {
    url: ENV.WAHA_URL,
    async handler(input, init = {}) {
      const url = new URL(input);
      if (unreachable) return new Response('down', { status: 502 });
      if (url.pathname === '/api/sendText') return sent.push(JSON.parse(init.body)), new Response('{}');
      if (url.pathname === '/api/sessions' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        created.push(body);
        sessions[body.name] = { name: body.name, status: 'SCAN_QR_CODE' };
        return new Response('{}', { status: 201 });
      }
      if (url.pathname === '/api/sessions') return new Response(JSON.stringify(Object.values(sessions)));
      const one = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
      if (one && init.method === 'DELETE') return delete sessions[one[1]], new Response(null, { status: 204 });
      if (one) return sessions[one[1]] ? new Response(JSON.stringify(sessions[one[1]])) : new Response('{}', { status: 404 });
      if (url.pathname.endsWith('/auth/qr')) return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } });
      return new Response('{}');
    },
  };
  const restore = installFetch({ supabase, waha, tokens: TOKENS });
  const e = env({ ...ENV, ...extra });
  const admin = async (path, { method = 'GET', body, token = 'owner-token' } = {}) => {
    const res = await worker.fetch(new Request(`https://vendwyze.test/api/admin${path}`, { method, headers: { Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined }), e, {});
    return { status: res.status, body: await res.json() };
  };
  usePlatformNumbers(numbers);
  return { supabase, sent, created, sessions, e, admin, restore: () => (restore(), usePlatformNumbers([])) };
}

const run = (name, options, body) => test(name, async () => {
  const t = setup(options);
  try {
    await body(t);
  } finally {
    t.restore();
  }
});

const AT = new Date('2027-01-05T12:00:00Z');
const later = (min) => new Date(AT.getTime() + min * 60_000);
const downSince = (row) => ({ ok: false, alerted_at: null, detail: 'FAILED', down_since: AT.toISOString(), tenant_id: null, ...row });

run('a send waits its turn, and a used-up cold allowance refuses', {
  rpcs: { whatsapp_send_slot: (a) => (a.p_cold ? { refused: true } : { wait_ms: 30 }) },
}, async (t) => {
  const started = Date.now();
  assert.equal(await sendSlot(config(t.e), 'ut-platform'), true);
  assert.ok(Date.now() - started >= 25);
  assert.equal(await sendSlot(config(t.e), 'ut-platform', { cold: true }), false);
});

run('the main number going down is told once, from the spare, after ten minutes', {
  sessions: { 'ut-platform': { name: 'ut-platform', status: 'FAILED' }, 'ut-spare-abc': { name: 'ut-spare-abc', status: 'WORKING' } },
  seed: { service_health: [downSince({ key: 'whatsapp:ut-platform' })] },
}, async (t) => {
  await checkHealth(t.e, { now: later(5) });
  assert.equal(t.sent.length, 0);
  await checkHealth(t.e, { now: later(11) });
  await checkHealth(t.e, { now: later(16) });
  assert.equal(t.sent.length, 1);
  assert.deepEqual([t.sent[0].session, t.sent[0].chatId], ['ut-spare-abc', '2348000000009@c.us']);
  assert.match(t.sent[0].text, /“Main number” is down \(FAILED\)/);

  t.sessions['ut-platform'].status = 'WORKING';
  await checkHealth(t.e, { now: later(20) });
  assert.match(t.sent[1].text, /working again/);
});

run("a store's owner hears about its own number, from ours", {
  sessions: { 'ut-platform': { name: 'ut-platform', status: 'WORKING' }, 'ut-spare-abc': { name: 'ut-spare-abc', status: 'WORKING' } },
  seed: {
    tenants: [{ id: STORE, name: 'Ada', slug: 'ada', status: 'active', billing_status: 'active', waha_session: 'ut-ada', waha_status: 'WORKING', whatsapp_number: '2348000000001' }],
    service_health: [downSince({ key: 'whatsapp:ut-ada', tenant_id: STORE })],
  },
}, async (t) => {
  await checkHealth(t.e, { now: later(11) });
  assert.equal(t.sent.length, 1);
  assert.deepEqual([t.sent[0].session, t.sent[0].chatId], ['ut-platform', '2348000000001@c.us']);
  assert.match(t.sent[0].text, /dashboard\/channels/);
});

run('the whole server being away is one problem, not one for every number', { unreachable: true }, async (t) => {
  await checkHealth(t.e, { now: AT });
  assert.deepEqual(t.supabase.tables.service_health.map((h) => h.key), ['whatsapp-server']);
});

run('a spare is added, linked by QR and learns its number, for owners only', { numbers: [MAIN] }, async (t) => {
  assert.equal((await t.admin('/whatsapp/numbers', { method: 'POST', body: { label: 'Spare' }, token: 'support-token' })).status, 403);
  const { body } = await t.admin('/whatsapp/numbers', { method: 'POST', body: { label: 'Spare' } });
  assert.equal((await t.admin(`/whatsapp/numbers/${body.session}/link`, { method: 'POST', body: {} })).status, 200);
  assert.deepEqual(t.created[0].config.webhooks[0].events, ['message', 'session.status']);
  assert.deepEqual(t.created[0].config.noweb.store, { enabled: true, fullSync: true });
  assert.match((await t.admin(`/whatsapp/numbers/${body.session}`)).body.qr, /^data:image/);
  assert.equal((await t.admin(`/whatsapp/numbers/${body.session}`, { token: 'support-token' })).body.qr, null);

  assert.equal((await t.admin(`/whatsapp/numbers/${body.session}/use`, { method: 'POST', body: {} })).status, 409);
  t.sessions[body.session] = { name: body.session, status: 'WORKING', me: { id: '2348154765699@c.us' } };
  assert.equal((await t.admin(`/whatsapp/numbers/${body.session}`)).body.phone, '2348154765699');
  assert.ok(t.supabase.tables.operator_audit.length >= 2);
});

run('moving to the spare changes the number everything uses', {
  sessions: { 'ut-spare-abc': { name: 'ut-spare-abc', status: 'WORKING' } },
  rpcs: { use_platform_number: (a, tables) => (tables.platform_numbers.forEach((n) => { n.active = n.session === a.p_session; }), null) },
}, async (t) => {
  assert.equal((await t.admin('/whatsapp/numbers/ut-spare-abc/use', { method: 'POST', body: {} })).status, 200);
  const res = await worker.fetch(new Request('https://vendwyze.test/api/whatsapp-number'), t.e, {});
  assert.deepEqual(await res.json(), { phone: '2348154765612' });
  assert.equal(config(t.e).wahaSession, 'ut-spare-abc');
  assert.equal((await t.admin('/whatsapp/numbers/ut-spare-abc/remove', { method: 'POST', body: {} })).status, 409);
});

run("the alert can't go to one of Vendwyze's own numbers", {}, async (t) => {
  const save = (body) => t.admin('/whatsapp/settings', { method: 'POST', body });
  assert.equal((await save({ alert_phone: '08154765611', cold_daily_cap: 20 })).status, 400);
  assert.equal((await save({ alert_phone: '08031234567', cold_daily_cap: 10 })).status, 200);
  assert.deepEqual([t.supabase.tables.whatsapp_settings[0].alert_phone, t.supabase.tables.whatsapp_settings[0].cold_daily_cap], ['2348031234567', 10]);
});
