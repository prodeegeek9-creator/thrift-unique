import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeSupabase, installFetch, env, failure } from './fake-supabase.mjs';
import worker from '../index.js';
import { runJobs } from '../lib/jobs.js';
import { usePlans } from '../lib/plans.js';
import { DEFAULT_CATALOG } from '../../shared/planCatalog.js';
import { checkTemplate, checkAttributes, showAttribute, keyFor } from '../../shared/templates.js';

// The core: plans and limits read from the database, listing templates, the
// one way a listing is saved, and the job queue.

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const LISTING = '33333333-3333-4333-8333-333333333333';
const CARS = '44444444-4444-4444-8444-444444444444';
const THEIRS = '55555555-5555-4555-8555-555555555555';
const WAHA = 'https://waha.test';
const photo = (n = 1, tenant = TENANT) => `${tenant}/${n}.jpg`;

const TOKENS = {
  'tok-staff': { id: 'u-staff', email: 's@example.com' },
  'tok-stranger': { id: 'u-stranger', email: 'x@example.com' },
  'tok-owner': { id: 'op-owner', email: 'op@example.com' },
  'tok-support': { id: 'op-support', email: 'su@example.com' },
};

const CAR_FIELDS = [
  { key: 'make', label: 'Make', type: 'text', required: true },
  { key: 'year', label: 'Year', type: 'number', required: true, min: 1950, max: 2100, plain: true },
  { key: 'fuel', label: 'Fuel type', type: 'select', required: false, options: ['Petrol', 'Diesel'] },
  { key: 'papers', label: 'Papers', type: 'image', required: false },
];

function setup({ seed = {}, rpcs = {}, wahaStatus = 201 } = {}) {
  usePlans();
  const posts = [];
  const sb = makeFakeSupabase(
    {
      tenants: [{ id: TENANT, slug: 'ada', name: 'Ada', tier: 'growth', status: 'active', commission_pct: 7, plan_price: null, waha_session: 'ada', waha_status: 'WORKING' }],
      tenant_members: [{ tenant_id: TENANT, user_id: 'u-staff', role: 'staff' }],
      platform_admins: [
        { user_id: 'op-owner', level: 'owner' },
        { user_id: 'op-support', level: 'support' },
      ],
      products: [
        { id: LISTING, tenant_id: TENANT, public_code: 'AAAA1', title: 'Jacket', price: 5000, condition: 'good', images: [photo()], status: 'active', quantity_available: 3, template_id: null, attributes: {} },
      ],
      listing_templates: [
        { id: CARS, tenant_id: null, name: 'Cars', uses_condition: false, active: true, version: 2, sort_order: 10 },
        { id: THEIRS, tenant_id: OTHER, name: 'Private', uses_condition: false, active: true, version: 1, sort_order: 20 },
      ],
      listing_template_versions: [
        { template_id: CARS, version: 1, fields: [] },
        { template_id: CARS, version: 2, fields: CAR_FIELDS },
        { template_id: THEIRS, version: 1, fields: [] },
      ],
      ...seed,
    },
    { rpcs }
  );
  const restore = installFetch({
    supabase: sb,
    tokens: TOKENS,
    waha: {
      url: WAHA,
      handler: async (url, init) => {
        posts.push({ url, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: wahaStatus });
      },
    },
  });
  return { sb, posts, restore: () => { usePlans(); restore(); } };
}

const testEnv = () => env({ WAHA_URL: WAHA, WAHA_API_KEY: 'k', PUBLIC_ORIGIN: 'https://shop.test' });

async function call(path, { token = 'tok-staff', body, method = body ? 'POST' : 'GET' } = {}) {
  const waits = [];
  const res = await worker.fetch(
    new Request(`https://shop.test${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }),
    testEnv(),
    { waitUntil: (p) => waits.push(p) }
  );
  await Promise.all(waits);
  return { status: res.status, body: await res.json() };
}

const car = (extra = {}) => ({
  tenant: TENANT, template_id: CARS, title: 'Corolla', price: 4_500_000, images: [photo(9)],
  attributes: { make: 'Toyota', year: 2015 }, ...extra,
});

// ── templates ────────────────────────────────────────────────────────────────

test('a template is checked and given stable keys', () => {
  const { template } = checkTemplate({
    name: ' Phones ', fields: [
      { label: 'Storage size', type: 'select', options: ['64GB', '64GB', ' 128GB '], required: true },
      { key: 'old_key', label: 'Renamed since', type: 'text' },
    ],
  });
  assert.equal(template.name, 'Phones');
  assert.deepEqual(template.fields.map((f) => f.key), ['storage_size', 'old_key']);
  assert.deepEqual(template.fields[0].options, ['64GB', '128GB']);
});

test('a template that cannot work is refused with the reason', () => {
  const one = (field) => checkTemplate({ name: 'Cars', fields: [field] }).error;
  assert.match(checkTemplate({ name: '', fields: [] }).error, /name/);
  assert.match(one({ label: 'Fuel', type: 'select', options: ['Petrol'] }), /two choices/);
  assert.match(one({ label: 'Fuel', type: 'script' }), /kind of answer/);
  assert.match(one({ label: 'Year', type: 'number', min: 5, max: 1 }), /bigger/);
  assert.match(checkTemplate({ name: 'Cars', fields: [{ label: 'A', type: 'text' }, { label: 'a', type: 'text' }] }).error, /two fields/);
});

test('answers are checked against their field', () => {
  const ok = checkAttributes(CAR_FIELDS, { make: ' Toyota ', year: '2,015', nonsense: 1 });
  assert.deepEqual(ok, { attributes: { make: 'Toyota', year: 2015 }, problems: [] });
  const bad = checkAttributes(CAR_FIELDS, { year: 1200, fuel: 'Water' });
  assert.deepEqual(bad.problems.map((p) => p.key), ['make', 'year', 'fuel']);
  assert.equal(checkAttributes([{ key: 'd', label: 'D', type: 'date' }], { d: '2027-02-31' }).problems.length, 1);
});

test('answers read naturally', () => {
  assert.equal(showAttribute(CAR_FIELDS[1], 2015), '2015');
  assert.equal(showAttribute({ type: 'number', unit: 'km' }, 90000), '90,000 km');
  assert.equal(showAttribute({ type: 'boolean' }, false), 'No');
  assert.equal(showAttribute({ type: 'multiselect' }, ['A', 'B']), 'A, B');
});

// ── saving a listing ─────────────────────────────────────────────────────────

test('a car is saved with its details, no condition, and as the person who saved it', async () => {
  const { sb, restore } = setup();
  try {
    const res = await call('/api/listings/save', { body: car() });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = sb.tables.products.at(-1);
    assert.deepEqual(row.attributes, { make: 'Toyota', year: 2015 });
    assert.equal(row.template_version, 2);
    assert.equal(row.condition, null);
    const rpc = sb.calls.find((c) => c.rpc === 'save_listing');
    assert.equal(rpc.args.p_actor, 'u-staff');
    assert.equal(rpc.args.p_source, 'dashboard');
  } finally { restore(); }
});

test('a category is tidied, kept by a page that never sends one, and cleared when emptied', async () => {
  const { sb, restore } = setup();
  try {
    await call('/api/listings/save', { body: car({ category: '  Family   cars ' }) });
    const row = sb.tables.products.at(-1);
    assert.equal(row.category, 'Family cars');
    await call('/api/listings/save', { body: car({ id: row.id }) });
    assert.equal(row.category, 'Family cars');
    await call('/api/listings/save', { body: car({ id: row.id, category: '' }) });
    assert.equal(row.category, null);
    assert.equal((await call('/api/listings/save', { body: car({ category: 'x'.repeat(41) }) })).status, 400);
  } finally { restore(); }
});

test('a listing with a missing or foreign answer is refused', async () => {
  const { sb, restore } = setup();
  try {
    const cases = [
      [car({ attributes: { make: 'Toyota' } }), /Year/],
      [car({ attributes: { make: 'Toyota', year: 2015, papers: photo(1, OTHER) } }), /photo/],
      [car({ images: [photo(1, OTHER)] }), /not yours/],
      [car({ images: [`${TENANT}/../${OTHER}/1.jpg`] }), /not yours/],
      [car({ images: ['https://evil.test/x.jpg'] }), /not yours/],
      [car({ images: [] }), /photo/],
      [car({ price: 0 }), /price/],
      [car({ title: ' ' }), /name/],
      [car({ template_id: THEIRS }), /no longer available/],
    ];
    for (const [body, why] of cases) {
      const res = await call('/api/listings/save', { body });
      assert.ok(res.status === 400 || res.status === 409, JSON.stringify(res));
      assert.match(res.body.error, why);
    }
    assert.equal(sb.tables.products.length, 1);
  } finally { restore(); }
});

test("somebody else's store is out of reach", async () => {
  const { sb, restore } = setup({
    seed: { products: [{ id: LISTING, tenant_id: OTHER, title: 'Theirs', price: 1, images: [], status: 'active' }] },
  });
  try {
    assert.equal((await call('/api/listings/save', { token: 'tok-stranger', body: car() })).status, 403);
    assert.equal((await call('/api/listings/save', { body: car({ tenant: OTHER }) })).status, 403);
    assert.equal((await call('/api/listings/save', { body: car({ id: LISTING }) })).status, 404);
    assert.equal((await call('/api/listings/state', { body: { tenant: TENANT, id: LISTING, state: 'sold' } })).status, 404);
    assert.equal((await call('/api/entitlements?tenant=' + OTHER)).status, 403);
    assert.equal(sb.tables.products[0].status, 'active');
  } finally { restore(); }
});

test('an edit keeps answers to fields the template has since dropped', async () => {
  const { sb, restore } = setup();
  Object.assign(sb.tables.products[0], { template_id: CARS, template_version: 1, attributes: { colour: 'Red', make: 'Honda' } });
  try {
    const res = await call('/api/listings/save', { body: car({ id: LISTING, images: [photo()] }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(sb.tables.products[0].attributes, { colour: 'Red', make: 'Toyota', year: 2015 });
  } finally { restore(); }
});

test('a stock change is refused when one sold in the meantime', async () => {
  const { sb, restore } = setup();
  const body = { tenant: TENANT, id: LISTING, title: 'Jacket', price: 5000, condition: 'good', images: [photo()], quantity: 5, expect_quantity: 4 };
  try {
    const res = await call('/api/listings/save', { body });
    assert.equal(res.status, 409);
    assert.equal(res.body.reason, 'stock_changed');
    assert.equal((await call('/api/listings/save', { body: { ...body, expect_quantity: 3 } })).status, 200);
    assert.equal(sb.tables.products[0].quantity_available, 5);
  } finally { restore(); }
});

test('a draft is only published when asked, and a video has to be the store\'s own', async () => {
  const { sb, restore } = setup();
  Object.assign(sb.tables.products[0], { status: 'draft', videos: [`${TENANT}/old.mp4`] });
  const body = { tenant: TENANT, id: LISTING, title: 'Jacket', price: 5000, condition: 'good', images: [photo()], quantity: 2 };
  try {
    assert.equal((await call('/api/listings/save', { body })).status, 200);
    assert.deepEqual([sb.tables.products[0].status, sb.tables.products[0].videos.length], ['draft', 1]);
    assert.equal((await call('/api/listings/save', { body: { ...body, videos: [`${OTHER}/v.mp4`] } })).status, 400);
    assert.equal((await call('/api/listings/save', { body: { ...body, videos: [], publish: true } })).status, 200);
    assert.deepEqual([sb.tables.products[0].status, sb.tables.products[0].videos], ['active', []]);
  } finally { restore(); }
});

test('a full plan says so in its own words', async () => {
  const { restore } = setup({
    rpcs: { save_listing: () => failure(409, 'PT409', 'Your plan has room for 10 live listings.', 'limit_reached') },
  });
  try {
    const res = await call('/api/listings/save', { body: car() });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'Your plan has room for 10 live listings.', reason: 'limit_reached' });
  } finally { restore(); }
});

test('marking sold empties the stock; a removed listing cannot be sold', async () => {
  const { sb, restore } = setup();
  const state = (s) => call('/api/listings/state', { body: { tenant: TENANT, id: LISTING, state: s } });
  try {
    assert.equal((await state('sold')).status, 200);
    assert.equal(sb.tables.products[0].quantity_available, 0);
    assert.equal((await state('archived')).status, 200);
    assert.equal((await state('sold')).status, 409);
    // Nothing was left, so it comes back with one unless told otherwise.
    assert.equal((await state('active')).status, 200);
    assert.equal(sb.tables.products[0].quantity_available, 1);
    assert.equal((await state('draft')).status, 400);
  } finally { restore(); }
});

// ── jobs ─────────────────────────────────────────────────────────────────────

test('"also post to Status" is queued with the listing and goes out straight after', async () => {
  const { sb, posts, restore } = setup();
  try {
    const res = await call('/api/listings/save', { body: car({ post_status: true }) });
    assert.equal(res.body.posting, true);
    assert.equal(sb.tables.jobs[0].status, 'done');
    const sent = posts.filter((p) => p.url.endsWith('/status/image'));
    assert.equal(sent.length, 1);
    // No condition on a car, so none in the caption.
    assert.match(sent[0].body.caption, /^Corolla\n₦4,500,000\n/);
  } finally { restore(); }
});

test('a refused post is tried again, then left as failed for the console', async () => {
  const { sb, restore } = setup({ wahaStatus: 500 });
  try {
    await call('/api/listings/save', { body: car({ post_status: true }) });
    const job = sb.tables.jobs[0];
    assert.equal(job.status, 'queued');
    for (let i = 0; i < 2; i += 1) {
      job.run_at = new Date(0).toISOString();
      await runJobs(testEnv());
    }
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 3);

    const list = await call('/api/admin/jobs', { token: 'tok-support' });
    assert.equal(list.body.failed[0].tenant_name, 'Ada');
    assert.equal((await call(`/api/admin/jobs/${job.id}/retry`, { token: 'tok-support', method: 'POST' })).status, 403);
    assert.equal((await call(`/api/admin/jobs/${job.id}/retry`, { token: 'tok-owner', method: 'POST' })).status, 200);
    assert.equal(job.status, 'queued');
    assert.equal(sb.tables.operator_audit.at(-1).action, 'job.retry');
  } finally { restore(); }
});

test('a job for something sold since, or already done, is not sent', async () => {
  const at = new Date().toISOString();
  const job = (id, product) => ({ id, kind: 'status.post', tenant_id: TENANT, payload: { product_id: product }, status: 'queued', attempts: 0, max_attempts: 3, run_at: at, created_at: at });
  const { sb, posts, restore } = setup({
    seed: {
      products: [
        { id: LISTING, tenant_id: TENANT, title: 'Sold', price: 1, images: [photo()], status: 'sold' },
        { id: CARS, tenant_id: TENANT, title: 'Posted', price: 1, images: [photo()], status: 'active' },
      ],
      listing_channel_posts: [{ product_id: CARS, channel: 'whatsapp', status: 'posted', posted_at: new Date(Date.now() + 1000).toISOString() }],
      jobs: [job('a', LISTING), job('b', CARS), { ...job('c', CARS), kind: 'unheard.of' }],
    },
  });
  try {
    assert.deepEqual(await runJobs(testEnv()), { done: 1, retried: 0, failed: 2 });
    assert.equal(posts.length, 0);
    assert.match(sb.tables.jobs[0].last_error, /no longer live/);
  } finally { restore(); }
});

// ── plans ────────────────────────────────────────────────────────────────────

test('the public price list holds only what is on sale, from the database', async () => {
  const catalog = structuredClone(DEFAULT_CATALOG);
  catalog.plans.find((p) => p.id === 'growth').price = 31_000;
  const { restore } = setup({ rpcs: { plan_catalog: () => catalog } });
  try {
    const { loadPlans } = await import('../lib/plans.js');
    await loadPlans({ supabaseUrl: 'https://test.supabase.co', serviceKey: 'k' }, { fresh: true });
    const res = await call('/api/plans', { token: null });
    assert.deepEqual(res.body.plans.map((p) => p.id), ['starter', 'growth', 'business']);
    assert.equal(res.body.plans[1].price, 31_000);
  } finally { restore(); }
});

test('an owner changes a plan limit with no deploy; support cannot', async () => {
  let saved;
  const { sb, restore } = setup({ rpcs: { save_plan: (a) => { saved = a.p_plan; return null; }, plan_catalog: () => DEFAULT_CATALOG } });
  const starter = DEFAULT_CATALOG.plans.find((p) => p.id === 'starter');
  const post = (body, token = 'tok-owner') => call('/api/admin/plans', { token, body });
  try {
    assert.equal((await post({ ...starter, limits: { active_listings: 50 } }, 'tok-support')).status, 403);
    assert.equal((await post({ ...starter, limits: { active_listings: '50' } })).status, 200);
    assert.deepEqual(saved.limits, { active_listings: 50 });
    assert.equal(saved.id, 'starter');
    assert.equal(sb.tables.operator_audit.at(-1).action, 'plan.update');

    assert.equal((await post({ ...starter, limits: { active_listings: 'lots' } })).status, 400);
    assert.equal((await post({ ...starter, commission_pct: '' })).status, 400);
    assert.equal((await post({ ...starter, price: '' })).status, 400, 'on sale without a price');
    assert.equal((await post({ name: 'Growth', commission_pct: 5 })).status, 409);
    assert.equal((await post({ id: 'nope', name: 'Nope', commission_pct: 5 })).status, 404);
  } finally { restore(); }
});

test('an add-on without a price needs one when it is given to a store', async () => {
  const catalog = { ...structuredClone(DEFAULT_CATALOG), addons: [{ id: 'extra', name: 'Extra', price: null, active: true, features: [], limits: {} }] };
  const { sb, restore } = setup({ rpcs: { plan_catalog: () => catalog } });
  const set = (body) => call(`/api/admin/tenants/${TENANT}/addon`, { token: 'tok-owner', body });
  try {
    assert.equal((await set({ addon: 'extra', quantity: 1 })).status, 400);
    assert.equal((await set({ addon: 'extra', quantity: 2, price: 1500 })).status, 200);
    assert.deepEqual(sb.calls.find((c) => c.rpc === 'set_tenant_addon').args, { target: TENANT, p_addon: 'extra', p_quantity: 2, p_price: 1500 });
  } finally { restore(); }
});

test("one store's limit can be set, and handed back to its plan", async () => {
  const { sb, restore } = setup();
  const set = (body) => call(`/api/admin/tenants/${TENANT}/limit`, { token: 'tok-owner', body });
  try {
    assert.equal((await set({ meter: 'active_listings', allowance: 20 })).status, 200);
    assert.equal(sb.tables.tenant_limits[0].allowance, 20);
    assert.equal((await set({ meter: 'active_listings', allowance: '' })).status, 200);
    assert.equal(sb.tables.tenant_limits[0].allowance, null);
    assert.equal((await set({ meter: 'active_listings', reset: true })).status, 200);
    assert.equal(sb.tables.tenant_limits.length, 0);
    assert.equal((await set({ meter: 'active_listings', topup: 5 })).status, 400);
    assert.equal((await set({ meter: 'made_up', allowance: 5 })).status, 404);
  } finally { restore(); }
});

test('a feature goes back to what the plan says', async () => {
  const { sb, restore } = setup();
  const set = (enabled) => call(`/api/admin/tenants/${TENANT}/flags`, { token: 'tok-owner', body: { flag: 'analytics', enabled } });
  const row = () => sb.tables.tenant_features.find((f) => f.flag === 'analytics');
  try {
    await set(true);
    assert.deepEqual([row().enabled, row().source], [true, 'override']);
    await set(null);
    assert.deepEqual([row().enabled, row().source], [false, 'plan']);
  } finally { restore(); }
});

test('an owner makes a template; support reads it; a store template is not theirs to edit', async () => {
  const { sb, restore } = setup({ rpcs: { save_listing_template: () => CARS } });
  const body = { name: 'Cars', fields: CAR_FIELDS };
  try {
    assert.equal((await call('/api/admin/templates', { token: 'tok-support', body })).status, 403);
    assert.equal((await call('/api/admin/templates', { token: 'tok-owner', body })).status, 200);
    assert.equal(sb.tables.operator_audit.at(-1).action, 'template.create');
    assert.equal((await call('/api/admin/templates', { token: 'tok-owner', body: { ...body, id: THEIRS } })).status, 404);
    const list = await call('/api/admin/templates', { token: 'tok-support' });
    assert.deepEqual(list.body.map((t) => [t.name, t.fields.length]), [['Cars', 4]]);
  } finally { restore(); }
});

test('no place left on the team is said before an account is made', async () => {
  const { sb, restore } = setup({
    seed: {
      tenant_members: [{ tenant_id: TENANT, user_id: 'u-staff', role: 'owner' }],
      tenant_features: [{ tenant_id: TENANT, flag: 'team', enabled: true }],
    },
    rpcs: { tenant_entitlements: () => ({ limits: [{ meter: 'team_members', allowance: 1, used: 1 }] }) },
  });
  try {
    const res = await call('/api/team/invite', { body: { tenant: TENANT, email: 'new@example.com', role: 'staff' } });
    assert.equal(res.status, 409);
    assert.match(res.body.error, /limit for team members is 1/);
    assert.equal(sb.tables.tenant_members.length, 1);
  } finally { restore(); }
});
