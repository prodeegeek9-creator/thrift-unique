import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import worker from '../index.js';
import { makeFakeSupabase, installFetch, env, SUPABASE_URL } from './fake-supabase.mjs';
import { config } from '../lib/env.js';
import { sign } from '../lib/sign.js';
import { seal, unseal } from '../lib/seal.js';
import { SiteError, callSite, publicUrlOnly, siteAddress } from '../lib/sites/http.js';
import { woocommerce } from '../lib/sites/woocommerce.js';
import { changedKeys, itemFrom, received, sealFor, snapshot, syncWebsites } from '../lib/siteSync.js';
import { adoptPetSite, withPetSite } from '../lib/petSite.js';
import { notifyLivePets } from '../routes/petListings.js';

// A store's own websites. What the database does (the queue, a sale landing
// once, plan limits) is in migration 0062.

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const GOWN = '44444444-4444-4444-8444-444444444444';
const SHOP = 'https://ada.com.ng';
const CK = `ck_${'a'.repeat(40)}`;
const CS = `cs_${'b'.repeat(40)}`;
const E = (extra = {}) => env({ PUBLIC_ORIGIN: 'https://vendwyze.ng', ...extra });
const cfg = { ...config(E()), publicOrigin: 'https://vendwyze.ng' };
const answer = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });

const product = (more = {}) => ({
  id: GOWN, tenant_id: TENANT, public_code: 'GOWN22', title: 'Red gown', description: 'Silk', price: 15000, condition: 'good',
  images: ['t/a.jpg'], quantity_available: 3, status: 'active', template_id: null, attributes: {}, ...more,
});

// `shop` answers the website's calls; `pubs` is what the queue hands out.
async function setup({ shop = () => answer({}), connection = {}, pubs = [], sold = true, tables = {}, rpcs = {}, ...rest } = {}) {
  const row = {
    id: SITE, tenant_id: TENANT, kind: 'woocommerce', name: 'Ada', url: SHOP, status: 'connected', auto_publish: true, settings: {}, refs: {},
    ...connection,
  };
  row.credentials ??= await sealFor(cfg, row, { consumer_key: CK, consumer_secret: CS, hook_secret: 'hook' });
  const queue = pubs.map((p) => ({
    id: 'pub-1', tenant_id: TENANT, connection_id: SITE, product_id: GOWN, enabled: true, state: 'live', external_id: '9', refs: {},
    wanted: 4, done: 3, lease: 'lease-1', ...p,
  }));
  const finished = [];
  const got = [];
  const supabase = makeFakeSupabase(
    {
      tenants: [{ id: TENANT, slug: 'ada', name: 'Ada', status: 'active', billing_status: 'active', tier: 'business', whatsapp_number: '2348000000001' }],
      tenant_members: [{ tenant_id: TENANT, user_id: 'u-owner', role: 'owner' }, { tenant_id: TENANT, user_id: 'u-staff', role: 'staff' }],
      tenant_features: sold ? [{ tenant_id: TENANT, flag: 'catalog_sync', enabled: true }] : [],
      products: [product()],
      connections: [row],
      publications: structuredClone(queue),
      ...tables,
    },
    {
      rpcs: {
        claim_publications: () => queue.splice(0, 1),
        finish_publication: (a) => (finished.push(a), 'live'),
        receive_publication: (a) => (got.push(a), true),
        website_counts: () => [{ connection_id: SITE, state: 'live', waiting: false, n: 2 }, { connection_id: SITE, state: 'failed', waiting: false, n: 1 }],
        recheck_publications: () => 1,
        ...rpcs,
      },
    }
  );
  const messages = [];
  const waha = { url: 'https://waha.test', async handler(url, init) {
    if (new URL(url).pathname === '/api/sendText') messages.push(JSON.parse(init.body));
    return answer({});
  } };
  const undo = installFetch({ supabase, waha, tokens: { owner: { id: 'u-owner' }, staff: { id: 'u-staff' } }, ...rest });
  const inner = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    if (!url.startsWith(SHOP)) return inner(input, init);
    const call = { method: init.method ?? 'GET', url: new URL(url), path: new URL(url).pathname.replace('/wp-json/wc/v3/', ''), headers: init.headers, body: init.body ? JSON.parse(init.body) : null };
    asked.push(call);
    return shop(call);
  };
  return { supabase, finished, got, asked, messages, restore: () => { globalThis.fetch = inner; undo(); } };
}
const WAHA = { WAHA_URL: 'https://waha.test', WAHA_API_KEY: 'k', WAHA_SESSION: 'ut-platform', WAHA_TYPING_MS: '0' };

const call = (path, body, token = 'owner') =>
  worker.fetch(
    new Request(`https://vendwyze.ng/api/websites${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }),
    E(),
    { waitUntil() {} }
  );

// ── ADDRESSES AND KEYS ───────────────────────────────────────────────────────

test('only public https addresses that are not ours are ever called', () => {
  for (const bad of [
    'http://ada.com', 'https://localhost', 'https://127.0.0.1', 'https://2130706433', 'https://0x7f.1', 'https://[::1]', 'https://10.0.0.4',
    'https://printer.local', 'https://db.internal', 'https://ada.com:8443', 'https://me:pw@ada.com', 'ftp://ada.com', 'https://vendwyze.ng', SUPABASE_URL, 'nonsense',
  ]) assert.equal(publicUrlOnly(bad, cfg), null, bad);
  assert.equal(publicUrlOnly('https://shop.ada.com.ng/x', cfg).hostname, 'shop.ada.com.ng');
  assert.equal(siteAddress(' http://Ada.com/wp-admin/index.php?x=1 ', cfg), 'https://ada.com');
  assert.equal(siteAddress('ada.com/shop/', cfg), 'https://ada.com/shop');
  assert.equal(siteAddress('two words', cfg), null);
});

test('a key is not carried to another address by a redirect', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => (seen.push(String(url)), new Response(null, { status: 302, headers: { location: 'https://elsewhere.com/' } }));
  try {
    await assert.rejects(callSite({ ...cfg }, `${SHOP}/x`, { headers: { Authorization: 'secret' } }), (e) => e instanceof SiteError && e.kind === 'refused');
    assert.deepEqual(seen, [`${SHOP}/x`]);
  } finally {
    globalThis.fetch = real;
  }
});

test('what is stored opens only for its own row and with our key', async () => {
  const sealed = await seal(cfg, { key: 'top' }, 'a:1');
  assert.ok(!sealed.includes('top'));
  assert.deepEqual(await unseal(cfg, sealed, 'a:1'), { key: 'top' });
  assert.equal(await unseal(cfg, sealed, 'b:1'), null);
  assert.equal(await unseal({ ...cfg, tokenSecret: 'another' }, sealed, 'a:1'), null);
});

// ── WHAT CHANGED, AND WHERE ──────────────────────────────────────────────────

test('only what differs is sent, and a website is not told of what it was never told before', () => {
  const was = snapshot(itemFrom(cfg, product()));
  assert.deepEqual(changedKeys(was, itemFrom(cfg, product())), []);
  assert.deepEqual(changedKeys(was, itemFrom(cfg, product({ price: 14000 }))), ['price']);
  assert.deepEqual(changedKeys(was, itemFrom(cfg, product({ status: 'sold' }))), ['quantity']);
  const { details, ...without } = was;
  assert.ok(details.length);
  assert.deepEqual(changedKeys(without, itemFrom(cfg, product())), []);
});

test('a sale and a new price on the website are told apart from our own changes', () => {
  const was = { price: 15000, quantity: 3 };
  const item = (price, quantity) => ({ price, quantity });
  assert.equal(received(was, { price: 15000, quantity: 3, in_stock: true }, item(15000, 3)), null);
  assert.equal(received(was, { price: 15000, quantity: 1, in_stock: true }, item(15000, 3)).delta, -2);
  assert.equal(received(was, { price: 12000, quantity: 3, in_stock: true }, item(15000, 3)).price, 12000);
  // Changed on both sides: ours stands, and is sent over theirs.
  const both = received(was, { price: 12000, quantity: 3, in_stock: true }, item(14000, 3));
  assert.equal(both.price, null);
  assert.equal(both.sent.price, 12000);
  // A website that doesn't count says only that it ran out.
  assert.equal(received(was, { price: 15000, quantity: null, in_stock: false }, item(15000, 2)).delta, -2);
});

// ── THE RUN ──────────────────────────────────────────────────────────────────

const onShop = (more = {}) => ({ id: 9, status: 'publish', price: '15000', regular_price: '15000', manage_stock: true, stock_quantity: 3, stock_status: 'instock', permalink: `${SHOP}/gown`, images: [], ...more });
const sentBefore = snapshot(itemFrom(cfg, product()));

test('a new price goes to the shop, and nothing else does', async () => {
  const s = await setup({ pubs: [{ sent: sentBefore }], tables: { products: [product({ price: 12500 })] }, shop: () => answer(onShop()) });
  try {
    assert.deepEqual(await syncWebsites(E()), { sent: 1, failed: 0 });
    const put = s.asked.find((c) => c.method === 'PUT');
    assert.equal(put.path, 'products/9');
    assert.deepEqual(put.body, { regular_price: '12500', sale_price: '' });
    assert.equal(s.finished[0].p_action, 'update');
    assert.equal(s.finished[0].p_seen, 4);
    assert.equal(s.finished[0].p_patch.sent.price, 12500);
  } finally {
    s.restore();
  }
});

test('a sale on the shop is put on the listing, and not sent back', async () => {
  const s = await setup({ pubs: [{ sent: sentBefore }], shop: () => answer(onShop({ stock_quantity: 2 })), rpcs: {} });
  s.supabase.tables.products[0].quantity_available = 3;
  try {
    // The database takes the sale off before the listing is read again.
    const inner = globalThis.fetch;
    globalThis.fetch = async (u, i) => {
      if (String(u).includes('/rpc/receive_publication')) s.supabase.tables.products[0].quantity_available = 2;
      return inner(u, i);
    };
    await syncWebsites(E());
    globalThis.fetch = inner;
    assert.equal(s.got.length, 1);
    assert.equal(s.got[0].p_delta, -1);
    assert.equal(s.got[0].p_lease, 'lease-1');
    assert.ok(!s.asked.some((c) => c.method !== 'GET'));
  } finally {
    s.restore();
  }
});

test('a product deleted on the shop is not made again by itself', async () => {
  const s = await setup({ pubs: [{ sent: sentBefore }], shop: () => answer({ code: 'woocommerce_rest_product_invalid_id', message: 'Invalid ID.' }, 404) });
  try {
    await syncWebsites(E());
    assert.equal(s.finished[0].p_patch.state, 'gone');
    assert.ok(!s.asked.some((c) => c.method !== 'GET'));
  } finally {
    s.restore();
  }
});

test('a key that stops working pauses the website and tells the store once', async () => {
  const s = await setup({ pubs: [{ sent: sentBefore }, { id: 'pub-2', sent: sentBefore }], shop: () => answer({ code: 'woocommerce_rest_cannot_view', message: 'Sorry' }, 401) });
  try {
    assert.deepEqual(await syncWebsites(E(WAHA)), { sent: 0, failed: 2 });
    assert.equal(s.supabase.tables.connections[0].status, 'broken');
    assert.equal(s.messages.length, 1);
    assert.match(s.messages[0].text, /dashboard\/websites/);
    assert.equal(s.finished[0].p_retry, true);
  } finally {
    s.restore();
  }
});

// ── WOOCOMMERCE ──────────────────────────────────────────────────────────────

const site = (more = {}) => ({ cfg: { ...cfg }, url: SHOP, credentials: { consumer_key: CK, consumer_secret: CS }, settings: {}, refs: {}, ...more });

test('a product already there by its code is used, out of the bin if need be', async () => {
  const s = await setup({
    shop: (c) => {
      if (c.method === 'POST') return answer({ code: 'woocommerce_rest_product_not_created', message: 'The product with SKU (GOWN22) is already present' }, 400);
      if (c.method === 'GET') return answer(c.url.searchParams.get('status') === 'trash' ? [{ id: 9 }] : []);
      return answer(onShop());
    },
  });
  try {
    const made = await woocommerce.publish(site(), itemFrom(cfg, product()));
    assert.equal(made.external_id, '9');
    assert.equal(s.asked.at(-1).body.status, 'publish');
  } finally {
    s.restore();
  }
});

test('a shop that prices in another currency is refused, and one that drops our header still works', async () => {
  let currency = 'USD';
  const s = await setup({
    shop: (c) => (c.headers.Authorization ? answer({ code: 'woocommerce_rest_cannot_view', message: 'No' }, 401) : answer({ value: currency })),
  });
  try {
    await assert.rejects(woocommerce.check(site()), /USD/);
    currency = 'NGN';
    const ok = site();
    await woocommerce.check(ok);
    assert.equal(ok.refs.key_in_url, true);
  } finally {
    s.restore();
  }
});

// ── THE ROUTES ───────────────────────────────────────────────────────────────

test('only owners and managers, only with the feature, and never the key', async () => {
  let s = await setup();
  try {
    assert.equal((await call(`?tenant=${TENANT}`, undefined, 'staff')).status, 403);
    assert.ok([401, 403].includes((await call(`?tenant=${TENANT}`, undefined, null)).status));
    const res = await call(`?tenant=${TENANT}`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(text).websites[0].counts, { on: 2, waiting: 0, failed: 1 });
    assert.ok(!/credentials|hook|v1\./.test(text));
  } finally {
    s.restore();
  }
  s = await setup({ sold: false });
  try {
    assert.equal((await call(`?tenant=${TENANT}`)).status, 403);
    // A store that left the plan can still take its key back.
    assert.equal((await call('/disconnect', { tenant: TENANT, id: SITE })).status, 200);
    assert.equal(s.supabase.tables.connections[0].credentials, null);
  } finally {
    s.restore();
  }
});

test("another store's website can't be reached", async () => {
  const s = await setup({ connection: { tenant_id: OTHER } });
  try {
    for (const path of ['/disconnect', '/check', '/settings', '/publish', '/finish']) {
      assert.equal((await call(path, { tenant: TENANT, id: SITE, on: true, all: true })).status, 404, path);
    }
  } finally {
    s.restore();
  }
});

test('WooCommerce can only hand over a key for a connection that was started here', async () => {
  const s = await setup({ connection: { status: 'pending', credentials: 'none' } });
  const key = (user_id) => call('/woocommerce-key', { user_id, consumer_key: CK, consumer_secret: CS }, null);
  try {
    assert.equal((await key('made-up')).status, 403);
    assert.equal((await key(await sign(cfg.tokenSecret, { use: 'receipt', c: SITE }, 60))).status, 403);
    const good = await sign(cfg.tokenSecret, { use: 'website', c: SITE }, 60);
    assert.equal((await key(good)).status, 200);
    const row = s.supabase.tables.connections[0];
    assert.equal((await unseal(cfg, row.credentials, `${TENANT}:${SITE}`)).consumer_key, CK);
    // Not connected until the shop has answered to it, and no second key after that.
    assert.equal(row.status, 'pending');
    row.status = 'connected';
    assert.equal((await key(good)).status, 409);
  } finally {
    s.restore();
  }
});

test('a message from the shop needs its signature, and our own change coming back is ignored', async () => {
  const s = await setup({ tables: { publications: [{ id: 'pub-1', connection_id: SITE, external_id: '9', sent: sentBefore }] } });
  const hook = async (body, secret = 'hook') => {
    const raw = JSON.stringify(body);
    const res = await worker.fetch(
      new Request(`https://vendwyze.ng/api/websites/hook/${SITE}`, { method: 'POST', body: raw, headers: { 'X-WC-Webhook-Signature': createHmac('sha256', secret).update(raw).digest('base64') } }),
      E(), { waitUntil() {} }
    );
    return [res.status, s.supabase.calls.filter((c) => c.rpc === 'recheck_publications').length];
  };
  try {
    assert.deepEqual(await hook(onShop({ stock_quantity: 1 }), 'wrong'), [401, 0]);
    assert.deepEqual(await hook(onShop()), [200, 0]);
    assert.deepEqual(await hook(onShop({ id: 77 })), [200, 0]);
    assert.deepEqual(await hook(onShop({ stock_quantity: 1 })), [200, 1]);
  } finally {
    s.restore();
  }
});

test('a custom website is sent what public/website-guide.txt says', async () => {
  const s = await setup({ connection: { kind: 'custom', url: `${SHOP}/in`, credentials: null } });
  const row = s.supabase.tables.connections[0];
  row.credentials = await sealFor(cfg, row, { secret: 'vws_x' });
  let raw;
  const inner = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).startsWith(SHOP) ? ((raw = i), answer({ id: 5, url: `${SHOP}/5` })) : inner(u, i));
  row.status = 'pending';
  try {
    assert.equal((await call('/finish', { tenant: TENANT, id: SITE })).status, 200);
    assert.deepEqual(JSON.parse(raw.body), { event: 'ping' });
    const stamp = raw.headers['X-Vendwyze-Timestamp'];
    assert.equal(raw.headers['X-Vendwyze-Signature'], createHmac('sha256', 'vws_x').update(`${stamp}.${raw.body}`).digest('hex'));
    assert.equal(row.status, 'connected');
  } finally {
    globalThis.fetch = inner;
    s.restore();
  }
});

// ── A PET STORE'S SITE ───────────────────────────────────────────────────────

const PETS = { PET_LISTINGS_URL: 'https://pets.ng/api/seller-listings', PET_LISTINGS_KEY: 'shared-key' };

test('moving a pet store to its own connection keeps what it had, and only if the site answers', async () => {
  let status = 401;
  const s = await setup({ petSite: { url: PETS.PET_LISTINGS_URL, handler: async () => answer({ live: [], missing: [] }, status) } });
  const c = config(E(PETS));
  try {
    assert.match((await adoptPetSite(c, TENANT, 'op')).error, /Nothing was changed/);
    assert.equal(s.supabase.tables.connections.filter((r) => r.kind === 'pet_site').length, 0);
    status = 200;
    assert.deepEqual(await adoptPetSite(c, TENANT, 'op'), { ok: true });
    // The same without the Worker's settings.
    const own = await withPetSite(config(E()), TENANT);
    assert.deepEqual([own.petListingsUrl, own.petListingsKey], [PETS.PET_LISTINGS_URL, 'shared-key']);
    assert.equal((await withPetSite(c, OTHER)).petListingsKey, 'shared-key');
  } finally {
    s.restore();
  }
});

test("each store's pets are asked about on its own site, and a site may only write as its store", async () => {
  const PET_ROW = '55555555-5555-4555-8555-555555555555';
  const own = { id: PET_ROW, tenant_id: TENANT, kind: 'pet_site', url: 'https://ada-pets.ng/api/x', name: 'x', status: 'connected', settings: {} };
  own.credentials = await seal(cfg, { key: 'own-key' }, `${TENANT}:${PET_ROW}`);
  const pet = (id, tenant_id, slug) => ({ id, tenant_id, slug, status: 'pending', attempts: 0, chat_id: 'x@c.us', created_at: new Date().toISOString() });
  const s = await setup({ tables: {
    connections: [own],
    tenant_features: [{ tenant_id: TENANT, flag: 'pet_listings', enabled: true }, { tenant_id: OTHER, flag: 'pet_listings', enabled: true }],
    pet_listings: [pet('p1', TENANT, 'one'), pet('p2', OTHER, 'two')],
  } });
  const asked = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (u, i) => (/pets\.ng/.test(String(u)) ? (asked.push([String(u), i.headers.Authorization]), answer({ live: [], missing: [] })) : inner(u, i));
  try {
    await notifyLivePets(E(PETS));
    assert.deepEqual(asked, [
      ['https://ada-pets.ng/api/x/status?slugs=one', 'Bearer own-key'],
      ['https://pets.ng/api/seller-listings/status?slugs=two', 'Bearer shared-key'],
    ]);
    const send = (key) => worker.fetch(new Request('https://vendwyze.ng/api/pet-store/send', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ text: 'hi', to: 'owner' }) }), E(PETS), { waitUntil() {} });
    s.supabase.calls.length = 0;
    await send('own-key');
    assert.match(s.supabase.calls.find((c) => c.table === 'tenants').search, new RegExp(TENANT));
    s.supabase.calls.length = 0;
    await send('shared-key');
    const looked = s.supabase.calls.find((c) => c.table === 'tenants').search;
    assert.ok(looked.includes(OTHER) && !looked.includes(TENANT));
    assert.equal((await send('nobody')).status, 401);
  } finally {
    globalThis.fetch = inner;
    s.restore();
  }
});
