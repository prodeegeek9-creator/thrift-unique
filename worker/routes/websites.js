import { require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { refusalIn } from '../lib/limits.js';
import { kickJobs } from '../lib/jobs.js';
import { sign, verify } from '../lib/sign.js';
import { timingSafeEqual } from '../lib/paystack.js';
import { SiteError, findWordpress, siteAddress } from '../lib/sites/http.js';
import { ADAPTERS, CONNECTION, hookUrl, kickSites, markBroken, openSite, sealFor } from '../lib/siteSync.js';

// A store's own websites.
//
// GET  /api/websites?tenant=…                 the websites, and how each is doing
// GET  /api/websites/listings?tenant=…&id=…   its listings there, and what happened to them
// GET  /api/websites/options?tenant=…&id=…    its categories, kinds of page, price fields
// POST /api/websites/start       { tenant, kind, url }      → where to approve it
// POST /api/websites/finish      { tenant, id, … }          connected, or why not
// POST /api/websites/settings    { tenant, id, … }
// POST /api/websites/publish     { tenant, id, on, products | all }
// POST /api/websites/import      { tenant, id, quantity }
// POST /api/websites/check       { tenant, id }
// POST /api/websites/disconnect  { tenant, id }
//
// Called by the website itself, with no session:
// POST /api/websites/woocommerce-key          the key, when the store approves
// POST /api/websites/hook/<id>                a product changed there
//
// Owners and managers only: a website's key can change anything in its shop.

const ROLES = ['owner', 'manager'];
const ID = /^[0-9a-f-]{36}$/i;
const APPROVE_MINUTES = 60;

class Refused extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export async function handleWebsites(request, env, path, ctx) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey', 'tokenSecret');
  cfg.publicOrigin = originOf(request, cfg);
  const url = new URL(request.url);
  const rest = path.slice('/api/websites'.length) || '/';
  const post = request.method === 'POST';

  if (post && rest === '/woocommerce-key') return takeKey(request, cfg);
  const hook = rest.match(/^\/hook\/([0-9a-f-]{36})$/i);
  if (post && hook) return fromWebsite(request, env, cfg, hook[1], ctx);

  const read = { '/': list, '/listings': listings, '/options': options }[rest];
  const write = { '/start': start, '/finish': finish, '/settings': settings, '/publish': publish, '/import': bringIn, '/check': check, '/disconnect': disconnect }[rest];
  const run = post ? write : request.method === 'GET' ? read : null;
  if (!run) return json({ error: 'Not found' }, 404);

  const body = post ? (await request.json().catch(() => null)) ?? {} : Object.fromEntries(url.searchParams);
  try {
    const member = await requireMember(request, cfg, body.tenant, { roles: ROLES });
    const on = await db(cfg).one('tenant_features', `tenant_id=eq.${member.tenantId}&flag=eq.catalog_sync&select=enabled`);
    // Disconnecting always works: a store that left the plan can take its key back.
    if (!on?.enabled && rest !== '/disconnect') throw new Refused('Connecting a website is not on your plan.', 403);
    const out = await run({ cfg, env, ctx, body, member, tenantId: member.tenantId });
    return json(out ?? { ok: true });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    if (err instanceof Refused) return json({ error: err.message }, err.status);
    if (err instanceof SiteError) return json({ error: err.message }, 502);
    const refused = refusalIn(err);
    if (refused) return json({ error: refused.message, reason: refused.hint }, 409);
    throw err;
  }
}

async function connectionOf({ cfg, tenantId, body }, { connected = false } = {}) {
  if (!ID.test(body.id ?? '')) throw new Refused('Which website?');
  const row = await db(cfg).one('connections', `id=eq.${body.id}&tenant_id=eq.${tenantId}&kind=neq.pet_site&select=${CONNECTION}`);
  if (!row) throw new Refused('No such website', 404);
  if (connected && row.status !== 'connected') throw new Refused('Connect that website first.', 409);
  return row;
}

// ── LOOKING ──────────────────────────────────────────────────────────────────

// Never the key, nor our own notes.
const shown = (c, counts) => ({
  id: c.id, kind: c.kind, name: c.name, url: c.url, status: c.status, auto_publish: c.auto_publish,
  settings: { category: c.settings?.category ?? null, type: c.settings?.type ?? null, price_field: c.settings?.price_field ?? null },
  can: ADAPTERS[c.kind].can, last_error: c.last_error, import: c.refs?.import ?? null, counts,
});

async function list({ cfg, tenantId }) {
  const [rows, counts] = await Promise.all([
    db(cfg).select('connections', `tenant_id=eq.${tenantId}&kind=neq.pet_site&status=in.(connected,broken)&select=${CONNECTION}&order=created_at.asc`),
    db(cfg).rpc('website_counts', { p_tenant: tenantId }),
  ]);
  return {
    websites: rows.map((c) => {
      const mine = counts.filter((n) => n.connection_id === c.id);
      const sum = (f) => mine.filter(f).reduce((n, r) => n + Number(r.n), 0);
      return shown(c, { on: sum((r) => ['live', 'sold'].includes(r.state)), waiting: sum((r) => r.waiting), failed: sum((r) => r.state === 'failed') });
    }),
  };
}

// The store's live listings, and anything else that is on the website.
async function listings(input) {
  const { cfg, tenantId } = input;
  const c = await connectionOf(input);
  const [pubs, live] = await Promise.all([
    db(cfg).select(
      'publications',
      `connection_id=eq.${c.id}&select=id,product_id,enabled,state,external_url,last_error,synced_at,wanted,done,product:products(title,price,status),attempts:publication_attempts(ok,detail,action,created_at)&attempts.order=id.desc&attempts.limit=3&order=created_at.desc&limit=500`
    ),
    db(cfg).select('products', `tenant_id=eq.${tenantId}&status=eq.active&select=id,title,price,status&order=created_at.desc&limit=500`),
  ]);
  const there = new Set(pubs.map((p) => p.product_id));
  return {
    listings: [
      ...pubs.map(({ wanted, done, product, ...p }) => ({ ...p, ...product, waiting: wanted > done && !['failed', 'gone'].includes(p.state) })),
      ...live.filter((p) => !there.has(p.id)).map((p) => ({ product_id: p.id, title: p.title, price: p.price, status: p.status, state: null, enabled: false, attempts: [] })),
    ],
  };
}

async function options(input) {
  const c = await connectionOf(input, { connected: true });
  return (await ADAPTERS[c.kind].options?.(await openSite(input.cfg, c))) ?? {};
}

// ── CONNECTING ───────────────────────────────────────────────────────────────

const randomSecret = (prefix) => prefix + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function start({ cfg, body, member, tenantId }) {
  const kind = body.kind;
  if (!Object.hasOwn(ADAPTERS, kind)) throw new Refused('Pick what kind of website it is.');
  const address = siteAddress(body.url, cfg, { exact: kind === 'custom' });
  if (!address) throw new Refused("Enter your website's address, like https://myshop.com");

  let site = { base: address, name: new URL(address).hostname };
  if (kind !== 'custom') {
    site = await findWordpress(cfg, address);
    if (kind === 'woocommerce' && !site.woocommerce) throw new Refused("That website doesn't have WooCommerce switched on. If it isn't a shop, choose WordPress.");
    if (kind === 'wordpress' && site.woocommerce && !body.sure) {
      throw new Refused('That website has a WooCommerce shop. Choose WooCommerce, so your items go into the shop.', 409);
    }
  }

  const same = `tenant_id=eq.${tenantId}&kind=eq.${kind}&url=eq.${encodeURIComponent(site.base)}`;
  let row = await db(cfg).one('connections', `${same}&select=${CONNECTION}`);
  if (row?.status === 'connected') throw new Refused('That website is already connected.', 409);
  if (!row) {
    row = await db(cfg).insert(
      'connections',
      { tenant_id: tenantId, kind, url: site.base, name: site.name, created_by: member.userId },
      { onConflict: 'tenant_id,kind,url' }
    );
    if (!row) throw new Refused('Try again in a moment.', 409);
  }

  if (kind === 'custom') {
    const secret = randomSecret('vws_');
    await keep(cfg, row, { secret });
    return { id: row.id, secret };
  }

  const back = `${cfg.publicOrigin}/dashboard/websites?connect=${row.id}`;
  if (kind === 'woocommerce') {
    const approve = new URL(`${site.base}/wc-auth/v1/authorize`);
    approve.search = new URLSearchParams({
      app_name: 'Vendwyze',
      scope: 'read_write',
      // WooCommerce hands this back with the key: which connection it is for.
      user_id: await sign(cfg.tokenSecret, { use: 'website', c: row.id }, APPROVE_MINUTES * 60),
      return_url: back,
      callback_url: `${cfg.publicOrigin}/api/websites/woocommerce-key`,
    });
    return { id: row.id, approve_url: approve.href };
  }

  // Its own approval page, on its own address and nobody else's.
  const page = site.approveUrl ? siteAddress(site.approveUrl, cfg, { exact: true }) : null;
  if (!page || new URL(page).hostname !== new URL(site.base).hostname) return { id: row.id, approve_url: null };
  const approve = new URL(page);
  approve.searchParams.set('app_name', 'Vendwyze');
  approve.searchParams.set('success_url', back);
  return { id: row.id, approve_url: approve.href };
}

// A new key for a connection that isn't in use.
async function keep(cfg, row, credentials) {
  await db(cfg).update('connections', `id=eq.${row.id}&status=neq.connected`, { credentials: await sealFor(cfg, row, credentials) }, { returning: false });
}

// WooCommerce sends the key here itself, before it sends the person back. Any
// answer but 200 makes it delete the key and say so.
async function takeKey(request, cfg) {
  const body = await request.json().catch(() => null);
  const claims = await verify(cfg.tokenSecret, body?.user_id);
  if (claims?.use !== 'website' || !ID.test(claims.c ?? '')) return json({ error: 'Not authorised' }, 403);
  if (!/^ck_[0-9a-f]{20,64}$/i.test(body.consumer_key ?? '') || !/^cs_[0-9a-f]{20,64}$/i.test(body.consumer_secret ?? '')) {
    return json({ error: 'No key' }, 400);
  }
  const row = await db(cfg).one('connections', `id=eq.${claims.c}&kind=eq.woocommerce&status=neq.connected&select=${CONNECTION}`);
  if (!row) return json({ error: 'Not waiting for a key' }, 409);
  await keep(cfg, row, { consumer_key: body.consumer_key, consumer_secret: body.consumer_secret });
  return json({ ok: true });
}

// The person is back from approving, or has typed a key. Nothing is connected
// until the website has answered to it.
async function finish(input) {
  const { cfg, env, ctx, body, member } = input;
  const row = await connectionOf(input);
  if (row.status === 'connected') return { ok: true, id: row.id };
  const adapter = ADAPTERS[row.kind];

  const site = await openSite(cfg, row);
  const typed = (v, max = 200) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);
  if (row.kind === 'woocommerce' && typed(body.consumer_key)) {
    site.credentials = { consumer_key: typed(body.consumer_key), consumer_secret: typed(body.consumer_secret) };
  }
  if (row.kind === 'wordpress' && typed(body.password)) {
    site.credentials = { username: typed(body.username), password: typed(body.password).replace(/\s+/g, '') };
  }
  if (!site.credentials) throw new Refused("The website hasn't sent us its approval yet. Press Approve there, or enter the key by hand.", 409);

  delete site.refs.key_in_url;
  try {
    await adapter.check(site);
  } catch (err) {
    if (err instanceof SiteError && err.kind === 'auth') throw new Refused("The website didn't accept that key. Try connecting again.", 409);
    throw err;
  }
  if (adapter.listen) {
    site.credentials.hook_secret ??= randomSecret('');
    site.refs.hooks = [];
    await adapter.listen(site, hookUrl(cfg, row.id), site.credentials.hook_secret);
  }

  const now = new Date().toISOString();
  await db(cfg).update(
    'connections', `id=eq.${row.id}`,
    {
      status: 'connected', credentials: await sealFor(cfg, row, site.credentials), refs: site.refs, last_error: null,
      connected_at: now, checked_at: now, created_by: member.userId,
    },
    { returning: false }
  );
  // Connected before: what it sold while we weren't listening.
  await db(cfg).rpc('recheck_publications', { p_connection: row.id });
  kickSites(env, ctx);
  return { ok: true, id: row.id };
}

async function disconnect(input) {
  const { cfg } = input;
  const row = await connectionOf(input);
  const site = await openSite(cfg, row);
  const left = site.credentials ? await ADAPTERS[row.kind].disconnect(site) : null;
  const { hooks, ...refs } = site.refs;
  // What is on the website stays there. The links are kept, so connecting the
  // same website again carries on where it was.
  await db(cfg).update('connections', `id=eq.${row.id}`, { status: 'disconnected', credentials: null, refs, last_error: null }, { returning: false });
  return { ok: true, note: left };
}

// ── RUNNING IT ───────────────────────────────────────────────────────────────

async function settings(input) {
  const { cfg, body } = input;
  const row = await connectionOf(input);
  const next = { ...row.settings };
  if ('category' in body) next.category = Number.isInteger(body.category) && body.category > 0 ? body.category : null;
  if ('type' in body) {
    const type = /^[a-z0-9_-]{1,60}$/i.test(body.type ?? '') ? body.type : 'posts';
    if (type !== (row.settings?.type ?? 'posts')) {
      // Its listings were made as the other kind, and can't be turned into this one.
      const there = await db(cfg).one('publications', `connection_id=eq.${row.id}&external_id=not.is.null&state=in.(live,sold)&select=id`);
      if (there) throw new Refused('Your listings are already on the website as another kind of page. Take them off it first, then change this.', 409);
      await db(cfg).update('publications', `connection_id=eq.${row.id}&external_id=not.is.null`, { external_id: null, external_url: null, sent: null, refs: {} }, { returning: false });
      next.price_field = null;
      next.category = null;
    }
    next.type = type;
  }
  if ('price_field' in body) {
    const f = body.price_field;
    next.price_field = /^[\w-]{1,100}$/.test(f?.key ?? '') ? { key: f.key, type: f.type === 'string' ? 'string' : 'number' } : null;
  }
  await db(cfg).update(
    'connections', `id=eq.${row.id}`,
    { settings: next, ...(typeof body.auto_publish === 'boolean' ? { auto_publish: body.auto_publish } : {}) },
    { returning: false }
  );
}

async function publish(input) {
  const { cfg, env, ctx, body, tenantId } = input;
  const row = await connectionOf(input, { connected: true });
  const on = body.on !== false;
  const all = body.all === true && on;
  const products = Array.isArray(body.products) ? body.products.filter((p) => ID.test(p)).slice(0, 500) : [];
  if (!all && !products.length) throw new Refused('Pick a listing.');
  const n = await db(cfg).rpc('set_publications', { p_tenant: tenantId, p_connection: row.id, p_products: all ? null : products, p_on: on });
  kickSites(env, ctx);
  return { ok: true, count: n };
}

async function bringIn(input) {
  const { cfg, env, ctx, body, member, tenantId } = input;
  const row = await connectionOf(input, { connected: true });
  if (!ADAPTERS[row.kind].can.import) throw new Refused("Products can't be brought in from this kind of website.");
  const quantity = body.quantity == null ? 1 : Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 9999) throw new Refused('Enter how many, from 1 up.');
  const busy = await db(cfg).one('jobs', `kind=eq.site.import&tenant_id=eq.${tenantId}&status=in.(queued,running)&select=id`);
  if (busy) throw new Refused('Your products are still being brought in.', 409);
  await db(cfg).update('connections', `id=eq.${row.id}`, { refs: { ...row.refs, import: { added: 0, drafts: 0, linked: 0, seen: 0, total: null, done: false } } }, { returning: false });
  await db(cfg).rpc('enqueue_job', {
    p_kind: 'site.import', p_tenant: tenantId, p_dedupe: `site.import:${row.id}:1`,
    p_payload: { connection_id: row.id, page: 1, quantity, actor: member.userId },
  });
  kickJobs(env, ctx);
}

async function check(input) {
  const { cfg } = input;
  const row = await connectionOf(input, { connected: true });
  const site = await openSite(cfg, row);
  try {
    await ADAPTERS[row.kind].check(site);
  } catch (err) {
    if (err instanceof SiteError && err.kind === 'auth') await markBroken(cfg, row, err.message);
    throw err;
  }
  await db(cfg).update('connections', `id=eq.${row.id}`, { last_error: null, checked_at: new Date().toISOString() }, { returning: false });
}

// ── FROM THE WEBSITE ─────────────────────────────────────────────────────────

const MAX_HOOK = 1_000_000;

// "A product changed." Only which one is taken from it: what it has now is
// read from the website when its turn comes (lib/siteSync.js), because these
// arrive late, twice and out of order.
async function fromWebsite(request, env, cfg, id, ctx) {
  const raw = await request.text();
  if (raw.length > MAX_HOOK) return json({ error: 'Too big' }, 413);
  // Its test that the address answers, sent unsigned as it is set up.
  if (/^webhook_id=\d+$/.test(raw)) return json({ ok: true });
  const row = await db(cfg).one('connections', `id=eq.${id}&kind=eq.woocommerce&select=${CONNECTION}`);
  const site = row?.credentials ? await openSite(cfg, row) : null;
  const secret = site?.credentials?.hook_secret;
  if (!secret) return json({ error: 'Not authorised' }, 401);

  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  if (!timingSafeEqual(request.headers.get('x-wc-webhook-signature') ?? '', expected)) {
    return json({ error: 'Not authorised' }, 401);
  }

  let product = null;
  try {
    product = JSON.parse(raw);
  } catch { /* nothing we can use */ }
  const external = product?.id == null ? null : String(product.id);
  if (!external) return json({ ok: true });

  const pub = await db(cfg).one('publications', `connection_id=eq.${id}&external_id=eq.${encodeURIComponent(external)}&select=sent`);
  if (!pub) return json({ ok: true, ignored: 'not one of ours' });
  // Our own change coming back: nothing to look at.
  const s = pub.sent ?? {};
  const echo =
    Number(product.price) === s.price && product.status === 'publish' && s.listed &&
    (product.manage_stock === true ? Number(product.stock_quantity) === s.quantity : (product.stock_status !== 'outofstock') === s.quantity > 0);
  if (echo) return json({ ok: true, ignored: 'no change' });
  await db(cfg).rpc('recheck_publications', { p_connection: id, p_external: [external] });
  kickSites(env, ctx);
  return json({ ok: true });
}
