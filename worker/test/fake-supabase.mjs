// A PostgREST stand-in, just wide enough for the queries the Worker makes.
//
// Not a general Postgres: it understands `col=eq.value` filters, `select=`,
// `limit=` and `order=`, because that is the whole surface worker/lib/supabase.js
// uses. Anything broader would be a second database to keep correct.
//
// The point is to exercise the real handlers — signature checks, idempotency,
// the payout write — against something that behaves like the live one for the
// cases that matter, without a network.

import { DEFAULT_CATALOG, planById } from '../../shared/planCatalog.js';

export const SUPABASE_URL = 'https://test.supabase.co';
export const SERVICE_KEY = 'service-key-for-tests';

// `rpcs` answers named functions: { public_store: (args, tables) => value }.
// Any other function answers [], as a set-returning function with no rows.
let touches = 0;

export function makeFakeSupabase(seed = {}, { rpcs = {} } = {}) {
  const tables = {
    tenants: [],
    tenant_features: [],
    products: [],
    buyers: [],
    orders: [],
    payouts: [],
    payout_items: [],
    bot_conversations: [],
    bot_messages: [],
    whatsapp_secrets: [],
    signups: [],
    tenant_members: [],
    submissions: [],
    listing_channel_posts: [],
    webhook_activity: [],
    payout_accounts: [],
    plan_invoices: [],
    billing_cards: [],
    refunds: [],
    nudge_events: [],
    disputes: [],
    operator_audit: [],
    payment_problems: [],
    reconciliation_runs: [],
    web_signup_codes: [],
    photo_categories: [],
    photo_shot_rules: [],
    listing_drafts: [],
    listing_photos: [],
    store_photo_categories: [],
    store_shot_rules: [],
    tenant_addons: [],
    tenant_limits: [],
    usage_topups: [],
    listing_templates: [],
    listing_template_versions: [],
    jobs: [],
    ai_usage: [],
    bot_inbox: [],
    platform_numbers: [],
    whatsapp_settings: [],
    whatsapp_pace: [],
    service_health: [],
    import_batches: [],
    import_rows: [],
    storefronts: [],
    delivery_options: [],
    storefront_domains: [],
    product_variants: [],
    inventory_movements: [],
    inventory_settings: [],
    stock_alerts: [],
    ...structuredClone(seed),
  };

  // products.quantity_available is not null default 1.
  for (const p of tables.products) p.quantity_available ??= 1;

  // Unique constraints the schema actually declares, so a test can prove a
  // replay collides rather than silently inserting twice.
  const unique = {
    orders: 'payment_ref',
    payouts: 'reference',
    // What makes a retried WAHA webhook a no-op instead of a second listing.
    bot_messages: 'external_id',
    signups: 'phone',
    webhook_activity: 'session',
    // Composite: one row per store and flag.
    tenant_features: ['tenant_id', 'flag'],
    tenant_limits: ['tenant_id', 'meter'],
    buyers: ['tenant_id', 'phone'],
    payout_accounts: 'tenant_id',
    billing_cards: 'tenant_id',
    plan_invoices: ['tenant_id', 'period_start'],
    refunds: 'order_id',
    bot_conversations: ['tenant_id', 'chat_id'],
    // The pet-store tables (migrations 0050-0052), each unique as the real table is.
    pet_sellers: ['tenant_id', 'chat_id'],
    pet_listings: ['tenant_id', 'slug'],
    pet_invites: ['tenant_id', 'phone'],
    pet_resends: 'id',
    pet_waitlist: ['tenant_id', 'chat_id'],
    consignor_accounts: ['tenant_id', 'seller_chat_id'],
    payment_problems: ['kind', 'key'],
    web_signup_codes: 'code',
    // A retried webhook is the same photo, not a second one.
    listing_photos: ['tenant_id', 'source_message_id'],
    // The draft filer can run twice; the item is filed once.
    submissions: 'draft_id',
    bot_inbox: 'external_id',
    service_health: 'key',
    storefronts: 'tenant_id',
    storefront_domains: 'tenant_id',
  };

  // Column defaults the real tables have, which the code reads back.
  const defaults = {
    storefront_domains: () => ({ status: 'pending', cloudflare_id: null, problem: null, checked_at: null }),
    pet_waitlist: () => ({ status: 'pending', attempts: 0, error: null, sent_at: null }),
    consignor_account_changes: () => ({ id: crypto.randomUUID(), requested_at: new Date().toISOString(), status: 'pending', store_decision: 'pending' }),
    listing_drafts: () => ({ id: crypto.randomUUID(), status: 'awaiting_photos', flags: [], missing_shots: [], extracted: {}, updated_at: new Date().toISOString() }),
  };

  // Unique columns an UPDATE can collide on, answered with PostgREST's 409.
  const uniqueOnUpdate = { tenants: 'whatsapp_number' };

  // What the database does by itself (migration 0056), as far as the Worker's
  // tests need it. The real functions are tested in Postgres; a test that
  // wants another answer passes its own in `rpcs`.
  function followPlan(tenantId, tier) {
    const has = planById(DEFAULT_CATALOG, tier)?.features ?? [];
    tables.tenant_features = tables.tenant_features.filter((r) => r.tenant_id !== tenantId || r.source === 'override');
    for (const { key } of DEFAULT_CATALOG.features) {
      if (tables.tenant_features.some((r) => r.tenant_id === tenantId && r.flag === key)) continue;
      tables.tenant_features.push({ tenant_id: tenantId, flag: key, enabled: has.includes(key), source: 'plan' });
    }
  }

  // Migration 0059, as far as the Worker can tell: what is left and what it is
  // marked as. The ledger, alerts and locking are the real functions' business.
  const optionsIn = (id) => tables.product_variants.filter((v) => v.product_id === id);
  function syncOptions(p) {
    const own = optionsIn(p.id);
    if (!own.length) return;
    p.quantity_available = own.reduce((n, v) => n + v.quantity, 0);
    if (own.every((v) => v.price != null)) p.price = Math.min(...own.map((v) => v.price));
  }
  function setStock(p, option, n) {
    if (option) option.quantity = n;
    else p.quantity_available = n;
    if (option) syncOptions(p);
    if (p.status === 'active' && !p.quantity_available) Object.assign(p, { status: 'sold', sold_at: new Date().toISOString() });
    else if (p.status === 'sold' && p.quantity_available) Object.assign(p, { status: 'active', sold_at: null });
  }
  function saveOptions(p, { variants, variant_label: label }) {
    if (!variants) return;
    let next = p.last_variant_number ?? 0;
    const kept = variants.map((v) => {
      const had = v.id ? tables.product_variants.find((x) => x.id === v.id) : null;
      const { id: _i, expect: _e, ...rest } = v;
      return { id: crypto.randomUUID(), tenant_id: p.tenant_id, product_id: p.id, price: null, quantity: 0, number: had?.number ?? (next += 1), ...had, ...rest };
    });
    tables.product_variants = [...tables.product_variants.filter((v) => v.product_id !== p.id), ...kept];
    Object.assign(p, { last_variant_number: next, variant_label: kept.length ? label ?? p.variant_label ?? 'Option' : null });
  }

  const builtin = {
    take_stock(a) {
      const p = tables.products.find((x) => x.id === a.p_product && x.tenant_id === a.p_tenant);
      const order = tables.orders.find((o) => o.id === a.p_order);
      if (order?.stock_taken != null) return order.stock_taken;
      const own = p ? optionsIn(p.id) : [];
      const option = own.length ? own.find((v) => v.id === a.p_variant) ?? [...own].sort((x, y) => y.quantity - x.quantity)[0] : null;
      const left = (option ? option.quantity : p?.quantity_available ?? 0) - 1;
      const theirs = p?.held_by_ref && p.held_by_ref !== a.p_ref && new Date(p.held_until) > new Date();
      const won = p?.status === 'active' && left >= 0 && !(theirs && left === 0);
      if (won) {
        setStock(p, option, left);
        if (!theirs) Object.assign(p, { held_by_ref: null, held_by_buyer: null, held_until: null });
      }
      if (order) order.stock_taken = won;
      return won;
    },
    return_stock(a) {
      const order = tables.orders.find((o) => o.id === a.p_order && o.tenant_id === a.p_tenant);
      const p = tables.products.find((x) => x.id === order?.product_id);
      if (order?.stock_taken !== true || !['active', 'sold'].includes(p?.status)) return false;
      const option = optionsIn(p.id).find((v) => v.id === order.variant_id) ?? null;
      setStock(p, option, (option ?? { quantity: p.quantity_available }).quantity + 1);
      order.stock_taken = false;
      return true;
    },
    adjust_stock(a) {
      const p = tables.products.find((x) => x.id === a.p_product && x.tenant_id === a.p_tenant);
      if (!p) return failure(404, 'PT404', 'No such listing');
      const own = optionsIn(p.id);
      const option = own.find((v) => v.id === a.p_variant) ?? null;
      if (own.length && !option) return failure(409, 'PT409', 'This listing comes in options. Say which one.', 'pick_option');
      const had = option ? option.quantity : p.quantity_available;
      if (a.p_expect != null && a.p_expect !== had) return failure(409, 'PT409', 'The stock has changed since.', 'stock_changed');
      setStock(p, option, Math.max(0, a.p_set ?? had + a.p_delta));
      tables.inventory_movements.push({ product_id: p.id, variant_id: option?.id ?? null, reason: a.p_reason, source: a.p_source, balance: option ? option.quantity : p.quantity_available });
      return p;
    },
    save_listing(a) {
      let row;
      if (a.p_id) {
        row = tables.products.find((p) => p.id === a.p_id && p.tenant_id === a.p_tenant);
        if (!row) return failure(404, 'PT404', 'No such listing');
        if (a.p_expect_quantity != null && row.quantity_available !== a.p_expect_quantity) {
          return failure(409, 'PT409', 'The stock changed while you were editing.', 'stock_changed');
        }
        const { variants, clear_prices: clear, removed_variants: _r, ...fields } = a.p_fields;
        Object.assign(row, fields);
        saveOptions(row, a.p_fields);
        if (clear) for (const v of optionsIn(row.id)) v.price = null;
        if (fields.status === 'sold') for (const v of optionsIn(row.id)) v.quantity = 0;
        syncOptions(row);
      } else {
        row = {
          id: crypto.randomUUID(), public_code: `PC${nextId++}`, tenant_id: a.p_tenant, created_at: new Date().toISOString(),
          condition: 'good', images: [], quantity_available: 1, status: 'active', allow_negotiation: false, attributes: {},
          ...a.p_fields,
        };
        delete row.variants;
        tables.products.push(row);
        saveOptions(row, a.p_fields);
        syncOptions(row);
      }
      for (const j of a.p_jobs ?? []) {
        tables.jobs.push({
          id: crypto.randomUUID(), kind: j.kind, tenant_id: a.p_tenant, payload: { ...j.payload, product_id: row.id },
          status: 'queued', attempts: 0, max_attempts: j.max_attempts ?? 5, run_at: new Date().toISOString(),
          created_at: new Date().toISOString(), last_error: null,
        });
      }
      return row;
    },
    // Quiet and leases are the real function's business.
    claim_bot_turn(a) {
      const open = tables.bot_inbox.filter((r) => r.tenant_id === a.p_tenant && r.chat_id === a.p_chat && !r.done_at);
      if (open.some((r) => r.claimed_at)) return [];
      for (const r of open) r.claimed_at = new Date().toISOString();
      return open;
    },
    consume_usage: () => ({ ok: true }),
    claim_jobs(a) {
      const due = tables.jobs.filter((j) => j.status === 'queued' && new Date(j.run_at) <= new Date()).slice(0, a.p_limit);
      for (const j of due) Object.assign(j, { status: 'running', attempts: j.attempts + 1 });
      return due;
    },
    finish_job(a) {
      const job = tables.jobs.find((j) => j.id === a.p_id && j.attempts === a.p_attempt && j.status === 'running');
      if (!job) return null;
      job.last_error = a.p_error;
      if (!a.p_error) job.status = 'done';
      else if (!a.p_retry || job.attempts >= job.max_attempts) job.status = 'failed';
      else Object.assign(job, { status: 'queued', run_at: new Date(Date.now() + 60_000).toISOString() });
      return job.status;
    },
    set_tenant_feature(a) {
      tables.tenant_features = tables.tenant_features.filter((r) => r.tenant_id !== a.target || r.flag !== a.p_flag);
      if (a.p_enabled === null) followPlan(a.target, tables.tenants.find((t) => t.id === a.target)?.tier);
      else tables.tenant_features.push({ tenant_id: a.target, flag: a.p_flag, enabled: a.p_enabled, source: 'override' });
      return null;
    },
  };

  const keyOf = (row, key) =>
    Array.isArray(key) ? key.map((k) => String(row[k])).join('|') : row[key];
  const hasKey = (row, key) =>
    Array.isArray(key) ? key.every((k) => row[k] != null) : row[key] != null;

  let nextId = 1;
  const calls = [];

  function parse(qs) {
    const p = new URLSearchParams(qs);
    const filters = [];
    let select = null;
    let limit = null;
    let order = null;

    for (const [k, v] of p) {
      if (k === 'select') select = v;
      else if (k === 'limit') limit = Number(v);
      else if (k === 'order') order = v;
      else if (k === 'on_conflict') continue;
      // or=(a.is.null,b.eq.x)
      else if (k === 'or') {
        const any = v.slice(1, -1).split(',').map((part) => {
          const [, col, op, val] = /^([a-z_]+)\.(eq|neq|is)\.(.*)$/s.exec(part);
          return { col, op, val };
        });
        filters.push({ op: 'or', any });
      }
      else {
        const m = /^(eq|neq|lt|gt|lte|gte|in|not\.in|not\.is|is)\.(.*)$/s.exec(v);
        if (m) filters.push({ col: k, op: m[1], val: m[2] });
      }
    }
    return { filters, select, limit, order };
  }

  // order=col.desc,col2.asc.nullslast — nulls last unless nullsfirst, as a
  // default PostgREST ascending sort would put them.
  function sorted(rows, order) {
    if (!order) return rows;
    const keys = order.split(',').map((part) => {
      const [col, ...mods] = part.split('.');
      return { col, desc: mods.includes('desc'), nullsFirst: mods.includes('nullsfirst') };
    });
    return [...rows].sort((a, b) => {
      for (const { col, desc, nullsFirst } of keys) {
        const x = a[col];
        const y = b[col];
        if (x == null && y == null) continue;
        if (x == null) return nullsFirst ? -1 : 1;
        if (y == null) return nullsFirst ? 1 : -1;
        const c = x < y ? -1 : x > y ? 1 : 0;
        if (c) return desc ? -c : c;
      }
      return 0;
    });
  }

  // `extracted->>source`: a key inside a jsonb column, read as text.
  const cellOf = (row, col) => {
    const arrow = col.indexOf('->>');
    if (arrow < 0) return row[col];
    const inner = row[col.slice(0, arrow)]?.[col.slice(arrow + 3)];
    return inner == null ? inner : String(inner);
  };

  const listOf = (val) =>
    val.replace(/^\(|\)$/g, '').split(',').map((v) => v.replace(/^"(.*)"$/, '$1'));

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.op === 'or') return f.any.some((x) => matches(row, [x]));
      const cell = cellOf(row, f.col);
      // As in SQL, NULL compares to nothing: lt, gt and neq never match it.
      if (['lt', 'gt', 'lte', 'gte', 'neq'].includes(f.op) && cell == null) return false;
      if (f.op === 'eq') return String(cell) === f.val;
      if (f.op === 'neq') return String(cell) !== f.val;
      if (f.op === 'lt') return new Date(cell) < new Date(f.val);
      if (f.op === 'gt') return new Date(cell) > new Date(f.val);
      if (f.op === 'lte') return new Date(cell) <= new Date(f.val);
      if (f.op === 'gte') return new Date(cell) >= new Date(f.val);
      if (f.op === 'is') return f.val === 'null' ? cell == null : String(cell) === f.val;
      if (f.op === 'not.is') return f.val === 'null' ? cell != null : String(cell) !== f.val;
      // PostgREST lets a list item be double-quoted (a chat id has an @ in it).
      if (f.op === 'in') return listOf(f.val).includes(String(cell));
      if (f.op === 'not.in') return cell != null && !f.val.replace(/[()]/g, '').split(',').includes(String(cell));
      return false;
    });
  }

  async function handler(url, init = {}) {
    const u = new URL(url);
    const [, , , table] = u.pathname.split('/'); // /rest/v1/<table>
    const method = init.method ?? 'GET';
    const { filters, limit, order } = parse(u.search.slice(1));

    calls.push({
      table,
      method,
      search: u.search,
      ...(table === 'rpc' ? { rpc: u.pathname.split('/')[4], args: JSON.parse(init.body ?? '{}') } : {}),
    });

    if (!(table in tables) && !u.pathname.includes('/rpc/')) {
      return new Response(`no such table ${table}`, { status: 404 });
    }

    if (u.pathname.includes('/rpc/')) {
      const name = u.pathname.split('/')[4];
      const fn = rpcs[name] ?? builtin[name];
      const out = fn ? fn(JSON.parse(init.body ?? '{}'), tables) : [];
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out ?? null), { status: 200 });
    }

    if (method === 'GET') {
      let rows = sorted(tables[table].filter((r) => matches(r, filters)), order);
      if (limit) rows = rows.slice(0, limit);
      return new Response(JSON.stringify(rows), { status: 200 });
    }

    // Answered the way PostgREST answers, including what it leaves out: with
    // Prefer: return=minimal an INSERT is 201 with an empty body and a PATCH
    // is 204. A fake that always sent JSON let a parser that choked on the
    // empty 201 through every test.
    const minimal = /return=minimal/.test(init.headers?.Prefer ?? '');

    if (method === 'POST') {
      const body = JSON.parse(init.body);
      const key = unique[table];

      // resolution=merge-duplicates: the clashing row takes the new values.
      if (key && hasKey(body, key) && /merge-duplicates/.test(init.headers?.Prefer ?? '')) {
        const existing = tables[table].find((r) => keyOf(r, key) === keyOf(body, key));
        if (existing) {
          Object.assign(existing, body);
          return new Response(minimal ? null : JSON.stringify([existing]), { status: 201 });
        }
      }

      if (key && hasKey(body, key) && tables[table].some((r) => keyOf(r, key) === keyOf(body, key))) {
        // resolution=ignore-duplicates inserts nothing: [] with
        // return=representation, which worker/lib/supabase.js turns into
        // null — what the payout path treats as "already done".
        return new Response(minimal ? null : JSON.stringify([]), { status: 201 });
      }

      // created_at defaults to now() on the real tables; queries filter on it.
      const row = { id: `row-${nextId++}`, created_at: new Date().toISOString(), ...(defaults[table]?.() ?? {}), ...body };
      // products.public_code has a column default in the real schema; the
      // storefront link and the bot's confirmation both read it back.
      if (table === 'products' && !row.public_code) row.public_code = `PC${nextId}`;
      tables[table].push(row);
      return new Response(minimal ? null : JSON.stringify([row]), { status: 201 });
    }

    if (method === 'PATCH') {
      const patch = JSON.parse(init.body);
      const hit = tables[table].filter((r) => matches(r, filters));
      const col = uniqueOnUpdate[table];
      if (col && patch[col] != null && tables[table].some((r) => !hit.includes(r) && r[col] === patch[col])) {
        return new Response(JSON.stringify({ code: '23505' }), { status: 409 });
      }
      // The database moves updated_at on every save (a trigger), which the
      // conditional saves in the pet intake rely on.
      const moved = table === 'bot_conversations' ? { updated_at: `${new Date().toISOString().slice(0, -1)}${String(++touches % 1000).padStart(3, '0')}+00:00` } : {};
      const moving = table === 'tenants' && patch.tier ? hit.filter((r) => r.tier !== patch.tier) : [];
      for (const r of hit) Object.assign(r, patch, moved);
      for (const r of moving) followPlan(r.id, patch.tier);
      return minimal
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify(hit), { status: 200 });
    }

    if (method === 'DELETE') {
      tables[table] = tables[table].filter((r) => !matches(r, filters));
      return new Response(null, { status: 204 });
    }

    return new Response('unsupported', { status: 405 });
  }

  return { tables, calls, uploads: [], downloads: [], missingObjects: [], handler };
}

// A refusal raised inside a database function, as PostgREST passes it on.
export function failure(status, code, message, hint = null) {
  return new Response(JSON.stringify({ code, message, hint, details: null }), { status });
}

// Installs a global fetch that routes Supabase and Paystack to fakes and
// refuses anything else, so a test cannot silently reach the network.
//
// `tokens` maps a bearer token to the user Supabase would resolve it to.
// Anything not in the map gets a 401, which is how requireOperator learns a
// token is forged — it never parses one itself.
export function installFetch({
  supabase,
  paystackAmountKobo = null,
  paystackStatus = 'success',
  paystackFeesKobo = 0,
  tokens = {},
  waha = null,
  // Any other Paystack call (initialize, transfers): (url, init) => Response.
  paystack = null,
  // Per reference, instead of the one answer above: ref => transaction data,
  // or null for a reference Paystack has never heard of.
  paystackVerify = null,
  // The photo-check service: { url, handler(url, init) }.
  photoCheck = null,
  // The site a pet store lists on (PET_LISTINGS_URL): { url, handler(url, init) }.
  petSite = null,
  // Where an approved pet is posted to social media (PET_SOCIAL_URL): { url, handler(url, init) }.
  petSocial = null,
  // The photo-checking model (OpenAI): { handler(url, init) }.
  vision = null,
  // Automate Naija's Supabase (AUTOMATE_NAIJA_SUPABASE_URL): { url, handler(url, init) }.
  automateNaija = null,
  // Anything else, e.g. Cloudflare's API: (url, init) => Response, or null to pass.
  other = null,
}) {
  const real = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    // fetch() takes a string, a URL or a Request, and real code uses all
    // three. Reading `.url` alone silently yields undefined for a URL object,
    // which makes every route below fall through to "tried to reach the
    // network" — a confusing way to find out you built a URL properly.
    const url = requestUrl(input);

    // Supabase Storage, which is a different origin path from PostgREST and
    // takes raw bytes rather than JSON.
    if (url.startsWith(`${SUPABASE_URL}/storage/v1/object/`)) {
      const path = url.slice(`${SUPABASE_URL}/storage/v1/object/`.length);
      // A read: a reviewed photo coming out of the private bucket.
      if ((init?.method ?? 'GET') === 'GET') {
        supabase.downloads.push(path);
        if (supabase.missingObjects.includes(path)) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      supabase.uploads.push({ path, contentType: init?.headers?.['Content-Type'] ?? null });
      return new Response(JSON.stringify({ Key: path }), { status: 200 });
    }

    if (waha && url.startsWith(waha.url)) return waha.handler(url, init);

    if (photoCheck && url.startsWith(photoCheck.url)) return photoCheck.handler(url, init);

    if (petSocial && url.startsWith(petSocial.url)) return petSocial.handler(url, init);

    if (petSite && url.startsWith(new URL(petSite.url).origin)) return petSite.handler(url, init);

    if (vision && url.startsWith('https://api.openai.com/')) return vision.handler(url, init);

    if (automateNaija && url.startsWith(automateNaija.url)) return automateNaija.handler(url, init);

    if (url === `${SUPABASE_URL}/auth/v1/user`) {
      const auth = init?.headers?.Authorization ?? '';
      const user = tokens[auth.replace(/^Bearer /, '')];
      return user
        ? new Response(JSON.stringify(user), { status: 200 })
        : new Response(JSON.stringify({ msg: 'invalid token' }), { status: 401 });
    }

    if (url.startsWith(SUPABASE_URL)) return supabase.handler(url, init);

    if (paystackVerify && url.startsWith('https://api.paystack.co/transaction/verify/')) {
      const data = paystackVerify(decodeURIComponent(url.split('/').pop()));
      return data
        ? new Response(JSON.stringify({ status: true, data }), { status: 200 })
        : new Response(JSON.stringify({ status: false, message: 'Transaction reference not found' }), { status: 404 });
    }

    if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
      if (paystackAmountKobo == null) return new Response('nope', { status: 404 });
      return new Response(
        JSON.stringify({ status: true, data: { amount: paystackAmountKobo, fees: paystackFeesKobo, status: paystackStatus } }),
        { status: 200 }
      );
    }

    if (paystack && url.startsWith('https://api.paystack.co/')) return paystack(url, init);

    const answer = other ? await other(url, init) : null;
    if (answer) return answer;

    throw new Error(`test tried to reach the network: ${url}`);
  };

  return () => {
    globalThis.fetch = real;
  };
}

export function requestUrl(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input?.url ?? String(input);
}

export function env(extra = {}) {
  return {
    SUPABASE_URL,
    SUPABASE_SERVICE_KEY: SERVICE_KEY,
    TOKEN_SECRET: 'token-secret-for-tests',
    PAYSTACK_SECRET_KEY: 'sk_test_secret',
    // Behaves like Cloudflare's asset layer where it matters: /index.html is
    // redirected to / with no body (html_handling), and a request carrying
    // If-None-Match gets a bodiless 304. Serving either as the page is blank.
    ASSETS: {
      fetch: async (req) => {
        const r = req instanceof Request ? req : new Request(req);
        if (new URL(r.url).pathname === '/index.html') {
          return new Response(null, { status: 307, headers: { location: '/' } });
        }
        if (r.headers.get('if-none-match')) return new Response(null, { status: 304 });
        return new Response(
          '<!DOCTYPE html><html><head><meta name="robots" content="noindex"><title>Vendwyze</title></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      },
    },
    ...extra,
  };
}
