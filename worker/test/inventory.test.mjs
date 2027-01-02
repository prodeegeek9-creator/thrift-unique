import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../index.js';
import { makeFakeSupabase, installFetch, env } from './fake-supabase.mjs';
import { usePlatformNumbers } from '../lib/platformNumbers.js';
import { commandAnswer, commandTurn, itemFrom, fieldsFor, reviewMessage, stockMessage } from '../lib/aiListing.js';
import { findItems, matchStockWords, readStockWords } from '../lib/stockWords.js';
import { findOption } from '../lib/options.js';
import { cartStep } from '../lib/cart.js';
import { parsePrice } from '../lib/bot.js';
import { cartLost, createCartCheckout } from '../lib/cartCheckout.js';
import { markSold, putBack } from '../lib/reservations.js';
import { sendStockAlerts } from '../routes/stockAlerts.js';
import { config } from '../lib/env.js';

// Stock, options and the words that change them. The rules the database keeps
// (the ledger, two sales at once, who may restock) are in migration 0059.

const TENANT = '11111111-1111-4111-8111-111111111111';
const PHONE = '44444444-4444-4444-8444-444444444441';
const GOWN = '44444444-4444-4444-8444-444444444442';
const OLD = '44444444-4444-4444-8444-444444444443';
const SMALL = '55555555-5555-4555-8555-555555555551';
const LARGE = '55555555-5555-4555-8555-555555555552';
const OWNER = '2348000000001@c.us';
const ENV = {
  WAHA_URL: 'https://waha.test', WAHA_API_KEY: 'k', WAHA_SESSION: 'ut-platform', WAHA_WEBHOOK_SECRET: 's', WAHA_TYPING_MS: '0',
  PUBLIC_ORIGIN: 'https://vendwyze.test', TOKEN_SECRET: 'tok',
};

const option = (id, number, name, quantity, price = null) => ({ id, tenant_id: TENANT, product_id: GOWN, number, name, quantity, price });
function setup() {
  usePlatformNumbers([]);
  const supabase = makeFakeSupabase({
    tenants: [{ id: TENANT, slug: 'ada', name: 'Ada Stores', status: 'active', billing_status: 'active', store_type: 'brand', tier: 'growth', commission_pct: 5, whatsapp_number: '2348000000001', waha_session: null }],
    tenant_members: [{ tenant_id: TENANT, user_id: 'u-owner', role: 'owner' }, { tenant_id: TENANT, user_id: 'u-staff', role: 'staff' }],
    products: [
      { id: PHONE, tenant_id: TENANT, public_code: 'IPHN15', title: 'iPhone 15 Pro', price: 900000, status: 'active', quantity_available: 1, images: ['a'] },
      { id: GOWN, tenant_id: TENANT, public_code: 'GOWN22', title: 'Ankara gown', price: 20000, status: 'active', quantity_available: 5, variant_label: 'Size', last_variant_number: 2, images: ['b'] },
      { id: OLD, tenant_id: TENANT, public_code: 'PUPP33', title: 'Black puppy', price: 800000, status: 'archived', quantity_available: 1, images: ['c'] },
    ],
    product_variants: [option(SMALL, 1, 'Small', 2), option(LARGE, 2, 'Large', 3, 25000)],
    carts: [], status_posts: [],
  });
  const sent = [];
  const waha = { url: ENV.WAHA_URL, ok: true, async handler(url, init) {
    if (new URL(url).pathname === '/api/sendText') {
      if (!waha.ok) return new Response('{}', { status: 500 });
      sent.push(JSON.parse(init.body));
    }
    return new Response('{}', { status: 200 });
  } };
  const paid = [];
  const paystack = async (url, init) => {
    const body = JSON.parse(init.body);
    paid.push(body);
    return new Response(JSON.stringify({ status: true, data: { authorization_url: `https://pay.test/${body.reference}`, reference: body.reference } }), { status: 200 });
  };
  const restore = installFetch({ supabase, waha, paystack, tokens: { owner: { id: 'u-owner', email: 'o@x.test' }, staff: { id: 'u-staff', email: 's@x.test' } } });
  let n = 0;
  const type = async (body) => {
    await worker.fetch(new Request('https://vendwyze.test/api/waha/webhook', {
      method: 'POST', headers: { 'X-Thrift-Secret': 's' },
      body: JSON.stringify({ event: 'message', session: 'ut-platform', payload: { id: `m${(n += 1)}`, from: OWNER, body, timestamp: 1 } }),
    }), env(ENV), {});
    return sent.at(-1)?.text ?? '';
  };
  const call = async (path, body, token = 'owner') => {
    const res = await worker.fetch(new Request(`https://vendwyze.test${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ tenant: TENANT, ...body }),
    }), env(ENV), {});
    return { status: res.status, body: await res.json() };
  };
  const product = (id) => supabase.tables.products.find((p) => p.id === id);
  const variant = (id) => supabase.tables.product_variants.find((v) => v.id === id);
  return { supabase, tables: supabase.tables, sent, waha, paid, restore, type, call, product, variant, cfg: config(env(ENV)) };
}
const run = (name, body) => test(name, async () => {
  const t = setup();
  try { await body(t); } finally { t.restore(); }
});

// ── the words ────────────────────────────────────────────────────────────────

const CATALOG = [
  { public_code: 'IPHN15', title: 'iPhone 15 Pro', price: 900000, quantity_available: 1, status: 'active' },
  { public_code: 'IPHMAX', title: 'iPhone 15 Pro Max', price: 1200000, quantity_available: 1, status: 'active' },
  { public_code: 'GOWN22', title: 'Ankara gown', price: 20000, quantity_available: 5, status: 'active', variant_label: 'Size', options: [option(SMALL, 1, 'Small', 2), option(LARGE, 2, 'Large', 3, 25000)] },
  { public_code: 'BLKPUP', title: 'Black puppy', price: 800000, quantity_available: 4, status: 'active' },
];
const read = (text) => matchStockWords(readStockWords(text), CATALOG);

test('everyday ways of saying it are read without any AI', () => {
  const cases = {
    'Mark the iPhone 15 Pro as sold.': ['sold', 'IPHN15'],
    'iphone 15 pro max don sold': ['sold', 'IPHMAX'],
    'I sold 2 black puppies': null,
    'sold 2 black puppys': ['sold', 'BLKPUP', { quantity: 2 }],
    'Change the price of the black puppy to 850,000 naira.': ['price', 'BLKPUP', { price: 850000 }],
    'price IPHN15 850k': ['price', 'IPHN15', { price: 850000 }],
    'price iphone 15 pro 850k': ['price', 'IPHN15', { price: 850000 }],
    'set the stock of black puppy to 7': ['quantity', 'BLKPUP', { quantity: 7 }],
    'restock BLKPUP 5': ['add', 'BLKPUP', { quantity: 5 }],
    'restock GOWN22-2 5': ['add', 'GOWN22', { quantity: 5, option: '-2' }],
    'add 3 more large ankara gown': ['add', 'GOWN22', { quantity: 3, option: '-2' }],
    'mark the black puppy as unavailable': ['remove', 'BLKPUP'],
    'take the black puppy down': ['remove', 'BLKPUP'],
  };
  for (const [text, want] of Object.entries(cases)) {
    const got = read(text);
    if (!want) { assert.equal(got, null, text); continue; }
    const [action, code, rest = {}] = want;
    assert.equal(got?.action, action, text);
    assert.deepEqual(got.items, [code], text);
    for (const [k, v] of Object.entries(rest)) assert.equal(got[k], v, `${text}: ${k}`);
  }
  assert.deepEqual(read('How many products do I currently have available?'), { question: true, items: [] });
  assert.deepEqual(read('how many ankara gowns are left?').items, ['GOWN22']);
  // Something to list, or ordinary talk.
  for (const text of ['add brown shoes', 'hello', 'I want to list a new item', 'brown bag 35k', 'sold my car yesterday']) assert.equal(read(text), null, text);
  assert.equal(parsePrice('850,000 naira'), 850000);
  assert.equal(findItems('iphone 15', CATALOG).length, 2);
});

test('a size called 42 is the size, and -2 is always the number', () => {
  const shoes = [{ number: 1, name: '41' }, { number: 2, name: '42' }];
  assert.equal(findOption(shoes, '42').number, 2);
  assert.equal(findOption(shoes, '2'), null);
  assert.equal(findOption(shoes, '-2').name, '42');
  const sizes = [{ number: 1, name: 'Large' }, { number: 2, name: 'Extra large' }];
  assert.equal(findOption(sizes, 'the extra large one', { loose: true }).number, 2);
  assert.equal(findOption(sizes, 'do you have large'), null);
});

test('a listing with options asks which, and changes only that one', () => {
  const which = commandTurn({ action: 'sold', items: ['GOWN22'] }, CATALOG);
  assert.match(which.replies[0], /1 Small: 2 in stock\n2 Large: 3 in stock/);
  const howMany = commandAnswer(which.draft, '2', CATALOG);
  assert.match(howMany.replies[0], /You have 3 of \*Ankara gown\* \(Large\) \(GOWN22-2\)\. How many/);
  const sure = commandAnswer(howMany.draft, '1', CATALOG);
  assert.match(sure.replies[0], /leaves 2/);
  assert.deepEqual(commandAnswer(sure.draft, 'yes', CATALOG).apply.stock, { variantId: LARGE, expect: 3, delta: -1, reason: 'sold' });

  const all = commandAnswer(which.draft, 'all', CATALOG);
  assert.equal(commandAnswer(all.draft, 'yes', CATALOG).apply.patch.status, 'sold');

  // The whole listing's price, and one size's.
  const every = commandTurn({ action: 'price', items: ['GOWN22'], price: 18000 }, CATALOG);
  assert.match(every.replies[0], /for every option/);
  assert.deepEqual(commandAnswer(every.draft, 'yes', CATALOG).apply.patch, { price: 18000, clear_prices: true });
  const one = commandTurn({ action: 'price', items: ['GOWN22'], price: 30000, option: 'large' }, CATALOG);
  assert.deepEqual(commandAnswer(one.draft, 'yes', CATALOG).apply.patch.variants.map((v) => v.price), [null, 30000]);
});

test('stock is answered with each option, and what is off sale is not counted', () => {
  assert.match(stockMessage(['GOWN22'], CATALOG), /5 in stock, ₦20,000\n {3}Small: 2\n {3}Large: 3, ₦25,000/);
  assert.match(stockMessage([], [...CATALOG, { public_code: 'X', title: 'Old', status: 'sold', quantity_available: 0 }]), /You have 4 items for sale, 11 pieces/);
});

test('the AI can list one product in several sizes', () => {
  const item = itemFrom({ title: 'Gown', price: 20000, options: { label: 'Size', list: [{ name: 'S', quantity: 2, price: null }, { name: 'L', quantity: null, price: 25000 }, { name: 's', quantity: 9, price: null }] } }, []);
  assert.equal(item.quantity, 3);
  assert.equal(item.price, 20000);
  const draft = { item, images: ['a'], videos: [] };
  assert.match(reviewMessage(draft, []), /Size:\n• S: 2 in stock\n• L: 1 in stock, ₦25,000/);
  const fields = fieldsFor(draft, [], { status: 'active' });
  assert.equal(fields.variant_label, 'Size');
  assert.equal(fields.variants.length, 2);
  // Nothing said about them later: kept.
  assert.equal(itemFrom({ price: 21000, options: null }, [], item).options.list.length, 2);
});

// ── over WhatsApp, without AI ────────────────────────────────────────────────

run('"Mark the iPhone 15 Pro as sold" finds it, confirms and updates it', async (t) => {
  assert.match(await t.type('Mark the iPhone 15 Pro as sold.'), /Mark \*iPhone 15 Pro\* \(IPHN15\) as sold\?/);
  assert.equal(t.product(PHONE).status, 'active');
  assert.match(await t.type('yes'), /is marked as sold/);
  assert.equal(t.product(PHONE).status, 'sold');
  // And back, with more.
  assert.match(await t.type('restock iphone 15 pro 3'), /goes back on your store page/);
  assert.match(await t.type('yes'), /now has 3 in stock, and is back/);
  assert.deepEqual([t.product(PHONE).status, t.product(PHONE).quantity_available], ['active', 3]);
});

run('NO changes nothing, something else drops the question, and the menu still works', async (t) => {
  await t.type('change the price of iphone 15 pro to 850k');
  assert.match(await t.type('no'), /nothing was changed/);
  assert.equal(t.product(PHONE).price, 900000);
  await t.type('change the price of iphone 15 pro to 850k');
  assert.match(await t.type('hi'), /what you can do here/);
  assert.equal(t.tables.bot_conversations[0].state, 'idle');
  assert.match(await t.type('mark the blue bicycle as sold'), /can't tell which/);
  assert.match(await t.type('How many products do I currently have available?'), /2 items for sale, 6 pieces/);
  assert.match(await t.type('add a new item'), /Send a photo/);
});

run('something taken down can be put back by name', async (t) => {
  assert.match(await t.type('put the black puppy back'), /Put \*Black puppy\* \(PUPP33\) back/);
  await t.type('yes');
  assert.equal(t.product(OLD).status, 'active');
});

run('a sale between the question and the YES is not lost', async (t) => {
  await t.type('restock GOWN22-1 5');
  t.variant(SMALL).quantity = 1;
  assert.match(await t.type('yes'), /now has 6 in stock/);
  // A count made before the sale is checked with them again.
  assert.match(await t.type('set the stock of GOWN22-1 to 4'), /from 6 to 4/);
  t.variant(SMALL).quantity = 5;
  assert.match(await t.type('yes'), /from 5 to 4/);
  await t.type('yes');
  assert.equal(t.variant(SMALL).quantity, 4);
});

// ── buying an option ─────────────────────────────────────────────────────────

const conv = (r) => ({ state: r.state, draft: r.draft, updated_at: new Date().toISOString() });
const gown = (over = {}) => ({ id: GOWN, title: 'Ankara gown', price: 20000, status: 'active', variant_label: 'Size', options: [option(SMALL, 1, 'Small', 2), option(LARGE, 2, 'Large', 3, 25000)], ...over });

test('a cart asks which size, and keeps two sizes apart', () => {
  const ctx = { store: 'Ada', products: { GOWN22: gown() } };
  const first = cartStep(null, { body: 'BUY GOWN22' }, ctx);
  assert.match(first.replies[0], /1 Small: ₦20,000\n2 Large: ₦25,000/);
  assert.match(cartStep(conv(first), { body: 'checkout' }, ctx).replies[0], /cart is empty/);
  assert.equal(cartStep(conv(first), { body: 'do you deliver to Jos?' }, ctx), null);
  const large = cartStep(conv(first), { body: 'large' }, ctx);
  assert.deepEqual(large.draft.items, [{ product_id: GOWN, code: 'GOWN22-2', title: 'Ankara gown (Large)', price: 25000, variant_id: LARGE }]);
  const both = cartStep(conv(large), { body: 'BUY GOWN22-1' }, ctx);
  assert.equal(both.draft.items.length, 2);
  assert.match(cartStep(conv(both), { body: 'remove GOWN22' }, ctx).replies[0], /Which one/);
  assert.equal(cartStep(conv(both), { body: 'remove GOWN22-2' }, ctx).draft.items[0].code, 'GOWN22-1');
  assert.equal(cartStep(conv(large), { body: 'remove GOWN22' }, ctx).state, 'idle');
  const gone = { ...ctx, products: { GOWN22: gown({ options: [option(SMALL, 1, 'Small', 0), option(LARGE, 2, 'Large', 3)] }) } };
  assert.match(cartStep(null, { body: 'buy gown22 small' }, gone).replies[0], /Small has sold out/);
});

run('a cart pays for each option at its own price, and a sold-out one is left out', async (t) => {
  t.variant(SMALL).quantity = 0;
  const [tenant] = t.tables.tenants;
  const items = [{ product_id: GOWN, title: 'Small', variant_id: SMALL }, { product_id: GOWN, title: 'Large', variant_id: LARGE }, { product_id: GOWN, title: 'No size' }];
  const made = await createCartCheckout(t.cfg, tenant, { chat: 'c', phone: '2348031234567', items, name: 'Ada', address: 'Somewhere' });
  assert.equal(made.total, 25000);
  assert.deepEqual(made.dropped, ['Small', 'No size']);
  assert.deepEqual([t.tables.orders[0].variant_id, t.tables.orders[0].variant_name], [LARGE, 'Large']);
  assert.deepEqual(await cartLost(t.cfg, TENANT, made.ref), []);
  t.variant(LARGE).quantity = 0;
  assert.deepEqual(await cartLost(t.cfg, TENANT, made.ref), ['Ankara gown (Large)']);
});

run('the item page needs a size, and the order is for that one', async (t) => {
  const buyer = { name: 'Ada Obi', phone: '08031234567', address: '12 Allen Avenue, Ikeja, Lagos' };
  const none = await t.call('/api/checkout', { code: 'GOWN22', ...buyer });
  assert.deepEqual([none.status, none.body.error], [400, 'Choose the size you want first.']);
  assert.equal((await t.call('/api/checkout', { code: 'GOWN22', variant: 9, ...buyer })).status, 400);
  const ok = await t.call('/api/checkout', { code: 'GOWN22', variant: 2, ...buyer });
  assert.equal(ok.status, 200);
  assert.equal(t.paid[0].amount, 2_500_000);
  const [order] = t.tables.orders;
  assert.equal(order.variant_name, 'Large');

  assert.equal(await markSold(t.cfg, { productId: GOWN, tenantId: TENANT, ref: order.payment_ref, orderId: order.id, variantId: LARGE }), true);
  assert.equal(t.variant(LARGE).quantity, 2);
  assert.equal(t.product(GOWN).quantity_available, 4);
  assert.equal(await putBack(t.cfg, { orderId: order.id, tenantId: TENANT }), true);
  assert.equal(await putBack(t.cfg, { orderId: order.id, tenantId: TENANT }), false);
  assert.equal(t.variant(LARGE).quantity, 3);
});

run('a payment link is for one option, from WhatsApp and the dashboard', async (t) => {
  assert.match(await t.type('LINK GOWN22 08031234567'), /\*GOWN22-1\* for Small\n• \*GOWN22-2\* for Large/);
  const text = await t.type('LINK GOWN22-2 08031234567');
  assert.match(text, /Ankara gown \(Large\)\* — ₦25,000/);
  const token = /\/pay\/(\S+)/.exec(text)[1];
  const page = await worker.fetch(new Request(`https://vendwyze.test/api/checkout/link/${token}`), env(ENV), {});
  assert.match(JSON.stringify(await page.json()), /Ankara gown \(Large\)/);

  assert.equal((await t.call('/api/listings/payment-link', { id: GOWN, phone: '08031234567' })).status, 400);
  assert.equal((await t.call('/api/listings/payment-link', { id: GOWN, variant: LARGE, phone: '08031234567' })).body.price, 25000);
});

// ── from the dashboard ───────────────────────────────────────────────────────

run('options are checked and saved with the listing', async (t) => {
  const save = (over) => t.call('/api/listings/save', { title: 'Shoe', price: 5000, images: [`${TENANT}/a.jpg`], condition: 'good', variant_label: 'Size', ...over });
  assert.match((await save({ variants: [{ name: '41', quantity: 1 }, { name: '41', quantity: 2 }] })).body.error, /there twice/);
  assert.match((await save({ variants: [{ name: '41', quantity: 0 }] })).body.error, /at least one option/);
  assert.match((await save({ variants: [{ name: '41', quantity: 1.5 }] })).body.error, /how many/);
  const ok = await save({ variants: [{ name: '41', quantity: 1, price: 4000 }, { name: '42', quantity: 2, price: 4500 }], price: null, low_stock_at: 1 });
  assert.equal(ok.status, 200);
  const p = t.product(ok.body.id);
  assert.deepEqual([p.quantity_available, p.price, p.variant_label, p.low_stock_at], [3, 4000, 'Size', 1]);
});

run('stock can be added, set and put back on sale; only the owner sets the alerts', async (t) => {
  assert.equal((await t.call('/api/listings/stock', { id: GOWN, delta: 2 })).body.reason, 'pick_option');
  assert.equal((await t.call('/api/listings/stock', { id: GOWN, variant: SMALL, delta: 2 }, 'staff')).body.quantity, 7);
  assert.equal((await t.call('/api/listings/stock', { id: GOWN, variant: SMALL, set: 1, expect: 3 })).body.reason, 'stock_changed');
  assert.equal((await t.call('/api/listings/stock', { id: PHONE })).status, 400);
  await t.call('/api/listings/state', { id: PHONE, state: 'sold' });
  assert.equal((await t.call('/api/listings/state', { id: PHONE, state: 'active' })).status, 409);
  assert.equal((await t.call('/api/listings/stock', { id: PHONE, set: 2 })).body.status, 'active');
  assert.equal((await t.call('/api/listings/state', { id: OLD, state: 'active' })).status, 200);
  assert.equal(t.product(OLD).status, 'active');

  assert.notEqual((await t.call('/api/listings/stock-settings', { low_stock_at: 3 }, 'staff')).status, 200);
  assert.equal((await t.call('/api/listings/stock-settings', { low_stock_at: 3, alert_whatsapp: false })).status, 200);
  assert.equal(t.tables.inventory_settings[0].low_stock_at, 3);
});

// ── running low ──────────────────────────────────────────────────────────────

run('the owner hears once about what is running low, and not about what was restocked', async (t) => {
  const alert = (id, product, over) => ({ id, tenant_id: TENANT, product_id: product, variant_id: null, kind: 'low', sent_at: null, ...over });
  t.variant(SMALL).quantity = 0;
  t.tables.stock_alerts.push(
    alert('a1', GOWN, { variant_id: SMALL, kind: 'out', quantity: 0 }),
    alert('a2', GOWN, { variant_id: LARGE, quantity: 2 }),
  );
  const job = { tenant_id: TENANT };
  t.waha.ok = false;
  await assert.rejects(sendStockAlerts(t.cfg, job));
  t.waha.ok = true;
  await sendStockAlerts(t.cfg, job);
  await sendStockAlerts(t.cfg, job);
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0].text, /Ankara gown \(Small\)\*: sold out/);
  assert.doesNotMatch(t.sent[0].text, /Large/);
  assert.match(t.sent[0].text, /restock GOWN22-1 5/);

  t.tables.inventory_settings.push({ tenant_id: TENANT, alert_whatsapp: false });
  t.tables.stock_alerts.push(alert('a3', PHONE, { quantity: 1 }));
  await sendStockAlerts(t.cfg, job);
  assert.equal(t.sent.length, 1);
});
