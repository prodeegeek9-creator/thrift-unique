import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { makeFakeSupabase, installFetch, env } from './fake-supabase.mjs';
import { filterQuery, readFilters } from '../../shared/catalogue.js';
import { forgetHost, readHostname, domainSweep } from '../lib/domains.js';
import { sourceOf } from '../routes/storefront.js';
import { config } from '../lib/env.js';

// Store pages: search and filters, a store's own domain, the Store page
// screen, and counting visits. The SQL itself is tested in Postgres.

const TENANT = '11111111-1111-4111-8111-111111111111';
const TOKENS = { owner: { id: 'u-owner' }, manager: { id: 'u-manager' }, staff: { id: 'u-staff' }, stranger: { id: 'u-none' } };
const DOMAIN_ENV = {
  PUBLIC_ORIGIN: 'https://vendwyze.test',
  CLOUDFLARE_ZONE_ID: 'zone1',
  CLOUDFLARE_API_TOKEN: 'cf-token',
  CUSTOM_DOMAIN_TARGET: 'stores.vendwyze.test',
};
const HOST = 'www.adasthrift.com';
const TARGET = 'ada-thrift.stores.vendwyze.test';

const seed = (extra = {}) => ({
  tenants: [{ id: TENANT, slug: 'ada-thrift', name: 'Ada Thrift', tier: 'growth', status: 'active', logo_url: 'old/logo.png' }],
  tenant_members: ['owner', 'manager', 'staff'].map((role) => ({ tenant_id: TENANT, user_id: `u-${role}`, role })),
  tenant_features: [{ tenant_id: TENANT, flag: 'custom_domain', enabled: true, source: 'override' }],
  ...extra,
});

const STORE = { slug: 'ada-thrift', name: 'Ada Thrift', logo_url: null, delivery: [] };
const ITEMS = { total: 0, all: 0, items: [], categories: [], conditions: [], price: {}, fields: [] };
const rpcs = (extra = {}) => ({
  public_storefront: ({ store_slug }) => (store_slug === 'ada-thrift' ? STORE : null),
  public_catalogue: () => ITEMS,
  ...extra,
});

const get = (url, e = env(), headers = {}) => worker.fetch(new Request(url, { headers, redirect: 'manual' }), e, {});
const post = (path, body, token, e = env()) =>
  worker.fetch(
    new Request(`https://vendwyze.test${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {},
    }), e, {});

test('filters survive the address and back, and nonsense is dropped', () => {
  const f = readFilters(new URLSearchParams('q=%20denim%20%20jacket&category=Jeans&condition=good&min=5,000&max=abc&sort=price_asc&f_gender=Male&f_BAD=1&x=y'));
  assert.deepEqual(f, { q: 'denim jacket', category: 'Jeans', condition: 'good', min: 5000, sort: 'price_asc', attrs: { gender: 'Male' } });
  assert.deepEqual(readFilters(new URLSearchParams(filterQuery(f))), f);
  assert.deepEqual(readFilters(new URLSearchParams('condition=toString&sort=new')), {});
});

test('the store API passes filters and paging on, and 404s an unknown store', async () => {
  const sb = makeFakeSupabase(seed(), { rpcs: rpcs() });
  const restore = installFetch({ supabase: sb });
  try {
    const res = await get('https://vendwyze.test/api/storefront/Ada-Thrift?q=bag&min=100&offset=24&limit=7');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { store: STORE, items: ITEMS });
    assert.deepEqual(sb.calls.find((c) => c.rpc === 'public_catalogue').args, { store_slug: 'ada-thrift', p: { q: 'bag', min: 100, offset: 24, limit: 7 } });
    await get('https://vendwyze.test/api/storefront/ada-thrift?limit=5000&offset=-1');
    assert.deepEqual(sb.calls.findLast((c) => c.rpc === 'public_catalogue').args.p, { offset: 0, limit: 24 });
    assert.equal((await get('https://vendwyze.test/api/storefront/nobody')).status, 404);
  } finally { restore(); }
});

test('a visit is counted without keeping who it was, and robots are not', async () => {
  const sb = makeFakeSupabase(seed(), { rpcs: rpcs({ record_store_view: () => null }) });
  const restore = installFetch({ supabase: sb });
  const view = (body, ua, ip = '1.2.3.4') => worker.fetch(new Request('https://vendwyze.test/api/storefront/ada-thrift/view', {
    method: 'POST', body: JSON.stringify(body), headers: { 'user-agent': ua, 'cf-connecting-ip': ip },
  }), env(), {});
  const counted = () => sb.calls.filter((c) => c.rpc === 'record_store_view').map((c) => c.args);
  try {
    assert.equal((await view({ kind: 'item', code: 'PC12', ref: 'https://l.instagram.com/' }, 'Phone')).status, 204);
    await view({ kind: 'store' }, 'Phone', '9.9.9.9');
    const [a, b] = counted();
    assert.equal(a.p_code, 'PC12');
    assert.equal(a.p_source, 'instagram');
    assert.match(a.p_visitor, /^[0-9a-f]{24}$/);
    assert.notEqual(a.p_visitor, b.p_visitor);
    await view({ kind: 'store' }, 'Googlebot/2.1');
    await view({ kind: 'item', code: "x' or 1" }, 'Phone');
    await view({ kind: 'other' }, 'Phone');
    assert.equal(counted().length, 2);
  } finally { restore(); }
  const host = 'vendwyze.test';
  assert.equal(sourceOf({ utm: 'WhatsApp_status', ref: 'https://google.com', host }), 'whatsapp');
  assert.equal(sourceOf({ ref: 'https://vendwyze.test/s/ada', agent: 'x', host }), 'direct');
  assert.equal(sourceOf({ ref: 'https://blog.example', agent: 'x', host }), 'other');
  assert.equal(sourceOf({ agent: 'Mozilla FBAN/FBIOS', host }), 'facebook');
});

// ── The Store page screen ────────────────────────────────────────────────────

test('the store page is saved by owners and managers, tidied first', async () => {
  const sb = makeFakeSupabase(seed(), { rpcs: rpcs({ save_storefront: () => null }) });
  const restore = installFetch({ supabase: sb, tokens: TOKENS });
  const save = (store, delivery, token = 'owner') => post('/api/store-settings/save', { tenant: TENANT, store, delivery }, token);
  try {
    assert.equal((await save({}, [], null)).status, 403);
    assert.equal((await save({}, [], 'staff')).status, 403);
    assert.equal((await save({}, [], 'stranger')).status, 403);
    assert.equal((await save({
      about: ' Thrift from Yaba ', phone: '0803 123 4567', instagram: 'https://www.instagram.com/adasthrift/?hl=en',
      logo_url: 'old/logo.png', cover_url: `${TENANT}/cover.jpg`,
    }, [{ area: 'Lagos', fee: '2500' }, { kind: 'pickup', area: 'Yaba', fee: '', eta: 'Today' }], 'manager')).status, 200);
    const { p_store: s, p_delivery: d, p_actor } = sb.calls.find((c) => c.rpc === 'save_storefront').args;
    assert.equal(p_actor, 'u-manager');
    assert.equal(s.about, 'Thrift from Yaba');
    assert.equal(s.phone, '2348031234567');
    assert.equal(s.instagram, 'adasthrift');
    assert.equal(s.logo_url, 'old/logo.png');
    assert.equal(s.address, null);
    assert.deepEqual(d, [{ kind: 'delivery', area: 'Lagos', fee: 2500, eta: null }, { kind: 'pickup', area: 'Yaba', fee: null, eta: 'Today' }]);

    const wrong = [
      [{ about: 'x'.repeat(601) }], [{ phone: '12' }], [{ email: 'nope' }], [{ instagram: 'a b' }],
      [{ cover_url: 'someone-else/c.jpg' }], [{ logo_url: `${TENANT}/../other/x.jpg` }],
      [{}, [{ area: '' }]], [{}, [{ area: 'Lagos', fee: -1 }]], [{}, [{ area: 'Lagos', fee: 'ten' }]],
      [{}, Array(21).fill({ area: 'Lagos' })],
    ];
    for (const [store, delivery] of wrong) assert.equal((await save(store, delivery)).status, 400, JSON.stringify([store, delivery]).slice(0, 90));
    assert.equal(sb.calls.filter((c) => c.rpc === 'save_storefront').length, 1);
  } finally { restore(); }
});

test('the screen reads back with what is left to set up', async () => {
  const sb = makeFakeSupabase(seed({ storefronts: [{ tenant_id: TENANT, about: 'Hi', city: 'Yaba' }] }), { rpcs: rpcs({ store_view_stats: () => ({ visitors: 3 }) }) });
  const restore = installFetch({ supabase: sb, tokens: TOKENS });
  try {
    const res = await get(`https://vendwyze.test/api/store-settings?tenant=${TENANT}`, env(), { Authorization: 'Bearer staff' });
    const body = await res.json();
    assert.equal(body.store.about, 'Hi');
    assert.equal(body.views.visitors, 3);
    assert.deepEqual(body.domain, { allowed: true, ready: false, target: null, hostname: null, status: null, problem: null });
    assert.deepEqual(body.setup, { look: true, about: true, contact: true, delivery: false, listing: false, bank: false, whatsapp: false });
  } finally { restore(); }
});

// ── A store's own domain ─────────────────────────────────────────────────────

test('a typed address becomes one that can carry the record', () => {
  const cfg = config(env(DOMAIN_ENV));
  const host = (raw) => readHostname(cfg, raw).hostname;
  assert.equal(host('AdasThrift.com'), 'www.adasthrift.com');
  assert.equal(host('https://adasthrift.com.ng/shop?x=1'), 'www.adasthrift.com.ng');
  assert.equal(host('shop.adasthrift.com'), 'shop.adasthrift.com');
  for (const bad of ['', 'ada', 'com.ng', 'ada thrift.com', '1.2.3.4', 'x.vendwyze.test', 'a.workers.dev']) {
    assert.throws(() => host(bad), undefined, bad);
  }
});

// DNS and Cloudflare, as far as domains.js asks them.
function outside({ cname = null, a = false } = {}) {
  const world = {
    cname, a, made: null, calls: [],
    handler(url, init = {}) {
      const u = new URL(url);
      if (u.hostname === 'cloudflare-dns.com') {
        const type = u.searchParams.get('type');
        const Answer = type === 'CNAME' ? (world.cname ? [{ type: 5, data: `${world.cname}.` }] : []) : world.a ? [{ type: 1, data: '1.1.1.1' }] : [];
        return Response.json({ Status: 0, Answer });
      }
      if (u.hostname !== 'api.cloudflare.com') return null;
      const method = init.method ?? 'GET';
      assert.equal(init.headers.Authorization, 'Bearer cf-token');
      world.calls.push(`${method} ${u.pathname.split('/custom_hostnames')[1]}`);
      if (method === 'POST') world.made = { id: 'ch1', ...JSON.parse(init.body), status: 'pending', ssl: { status: 'pending_validation' } };
      if (method === 'DELETE') world.made = null;
      if (u.pathname.endsWith('/custom_hostnames') && method === 'GET') return Response.json({ success: true, result: world.made ? [world.made] : [] });
      return world.made || method === 'DELETE'
        ? Response.json({ success: true, result: world.made })
        : Response.json({ success: false, errors: [{ code: 1436, message: 'not found' }] }, { status: 404 });
    },
  };
  return world;
}

test('a domain goes live only once its own record is there and the certificate is made', async () => {
  const e = env(DOMAIN_ENV);
  const live = (_, tables) => {
    const row = tables.storefront_domains.find((d) => d.status === 'active');
    return row ? { slug: 'ada-thrift', on: true } : null;
  };
  const sb = makeFakeSupabase(seed(), { rpcs: rpcs({ store_for_domain: live, claim_store_domain: (a, t) => t.storefront_domains[0].cloudflare_id }) });
  const world = outside();
  const restore = installFetch({ supabase: sb, tokens: TOKENS, other: world.handler });
  const check = async () => (await post('/api/store-settings/domain/check', { tenant: TENANT }, 'owner', e)).json();
  try {
    assert.equal((await post('/api/store-settings/domain', { tenant: TENANT, hostname: 'adasthrift.com' }, 'manager', e)).status, 403);
    assert.equal((await (await post('/api/store-settings/domain', { tenant: TENANT, hostname: 'adasthrift.com' }, 'owner', e)).json()).hostname, HOST);

    assert.match((await check()).problem, /can't see the record yet/);
    world.cname = 'other-store.stores.vendwyze.test';
    assert.match((await check()).problem, /points to other-store/);
    assert.deepEqual(world.calls, [], 'Cloudflare is not asked before the record is right');

    world.cname = TARGET;
    assert.equal((await check()).status, 'issuing');
    assert.equal(sb.tables.storefront_domains[0].cloudflare_id, 'ch1');
    forgetHost(HOST);
    assert.ok(!(await (await get(`https://${HOST}/`, e)).text()).includes('vendwyze-store'), 'not served yet');

    Object.assign(world.made, { status: 'active', ssl: { status: 'active' } });
    assert.deepEqual(await domainSweep(config(e)), { checked: 1, active: 1, failed: 0 });
    assert.equal(world.calls.filter((c) => c.startsWith('POST')).length, 1, 'made once');

    const html = await (await get(`https://${HOST}/`, e)).text();
    assert.match(html, /<meta name="vendwyze-store" content="ada-thrift">/);
    assert.match(html, new RegExp(`rel="canonical" href="https://${HOST}/"`));
    // Only the store is there: the dashboard and its API are not.
    assert.equal((await get(`https://${HOST}/dashboard`, e)).headers.get('location'), 'https://vendwyze.test/dashboard');
    assert.equal((await get(`https://${HOST}/api/store-settings?tenant=${TENANT}`, e)).status, 404);
    assert.equal((await get(`https://${HOST}/api/storefront/ada-thrift`, e)).status, 200);

    assert.equal((await post('/api/store-settings/domain/remove', { tenant: TENANT }, 'owner', e)).status, 200);
    assert.equal(world.made, null);
    assert.equal(sb.tables.storefront_domains.length, 0);
  } finally { restore(); forgetHost(HOST); }
});

test('without the extra, or before Cloudflare is set up, a domain is refused', async () => {
  const sb = makeFakeSupabase(seed({ tenant_features: [] }), { rpcs: rpcs() });
  const restore = installFetch({ supabase: sb, tokens: TOKENS });
  const add = async (e) => (await post('/api/store-settings/domain', { tenant: TENANT, hostname: 'adasthrift.com' }, 'owner', e)).status;
  try {
    assert.equal(await add(env(DOMAIN_ENV)), 403);
    sb.tables.tenant_features.push({ tenant_id: TENANT, flag: 'custom_domain', enabled: true });
    assert.equal(await add(env()), 503);
    assert.equal(sb.tables.storefront_domains.length, 0);
  } finally { restore(); }
});

test('a store that lost the extra sends its domain back to its Vendwyze page', async () => {
  const e = env(DOMAIN_ENV);
  const sb = makeFakeSupabase(seed(), { rpcs: rpcs({ store_for_domain: () => ({ slug: 'ada-thrift', on: false }) }) });
  const restore = installFetch({ supabase: sb });
  try {
    forgetHost(HOST);
    assert.equal((await get(`https://${HOST}/`, e)).headers.get('location'), 'https://vendwyze.test/s/ada-thrift');
  } finally { restore(); forgetHost(HOST); }
});
