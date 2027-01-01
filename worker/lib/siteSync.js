import { require_, originOf } from './env.js';
import { db } from './supabase.js';
import { publicUrl } from './media.js';
import { escapeHtml } from './http.js';
import { seal, unseal } from './seal.js';
import { chatId } from './waha.js';
import { SiteError } from './sites/http.js';
import { woocommerce } from './sites/woocommerce.js';
import { wordpress } from './sites/wordpress.js';
import { custom } from './sites/custom.js';
import { say } from '../routes/waha.js';
import { showAttribute } from '../../shared/templates.js';

// Keeping a store's websites the same as its listings (migration 0062).
//
// publications holds one row for each listing on each website. The database
// marks it whenever the listing changes, however it changed; this takes the
// marked ones, compares the listing with what the website was last sent, and
// sends the difference. It runs every minute, and straight after a save from
// the dashboard.
//
// Every website is an adapter in lib/sites/ with the same six actions:
//
//   check(site)                                 does it accept us?
//   publish(site, item)                         → { external_id, external_url, refs }
//   update(site, pub, item, changed)            → the same
//   setAvailability(site, pub, item, changed)   → the same; only the stock moved
//   remove(site, pub, item)                     take it off show
//   read(site, pub)                             what it has now; null if deleted
//
// and `can`, which says what it is unable to do. Those throw SiteError. Any of
// them may run twice for the same change.

export const ADAPTERS = { woocommerce, wordpress, custom };
export const CONNECTION = 'id,tenant_id,kind,name,url,status,auto_publish,settings,refs,credentials,last_error,checked_at,created_by';

const aboutOf = (c) => `${c.tenant_id}:${c.id}`;
export const sealFor = (cfg, connection, credentials) => seal(cfg, credentials, aboutOf(connection));

// A connection ready to call, with its key opened.
export async function openSite(cfg, connection) {
  const credentials = connection.credentials ? await unseal(cfg, connection.credentials, aboutOf(connection)) : null;
  return { ...connection, cfg, credentials, settings: connection.settings ?? {}, refs: { ...connection.refs } };
}

// ── THE LISTING, AS A WEBSITE GETS IT ────────────────────────────────────────

const CONDITIONS = { brand_new: 'Brand new', excellent: 'Excellent', good: 'Good', fair: 'Fair' };
const PRODUCT = 'id,tenant_id,public_code,title,description,price,condition,images,quantity_available,status,template_id,template_version,attributes';

export function itemFrom(cfg, product, fields = []) {
  const attributes = product.attributes ?? {};
  const details = [
    ...(product.condition ? [{ label: 'Condition', value: CONDITIONS[product.condition] ?? product.condition }] : []),
    ...fields
      .filter((f) => !f.private && !['image', 'video'].includes(f.type))
      .map((f) => ({ label: f.label, value: showAttribute(f, attributes[f.key]) }))
      .filter((d) => d.value != null)
      .map((d) => ({ label: d.label, value: String(d.value) })),
  ];
  const description = product.description ?? '';
  return {
    code: product.public_code,
    title: product.title,
    description,
    html: description.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`).join('\n'),
    price: Number(product.price),
    images: (product.images ?? []).map((path) => ({ path, url: publicUrl(cfg, path) })).filter((i) => i.url),
    details,
    // Sold is none left, whatever the number says.
    quantity: product.status === 'active' ? product.quantity_available : 0,
    listed: product.status !== 'archived',
    link: cfg.publicOrigin ? `${cfg.publicOrigin}/p/${product.public_code}` : null,
  };
}

// What is remembered as sent, and compared with next time.
export const snapshot = (item) => ({
  title: item.title,
  description: item.description,
  price: item.price,
  images: item.images.map((i) => i.path),
  details: item.details,
  quantity: item.quantity,
  listed: item.listed,
});

const KEYS = ['title', 'description', 'price', 'images', 'details', 'quantity', 'listed'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The database gives a detail's keys back in its own order.
const details = (list) => (list ?? []).map((d) => [d.label, d.value]);

export function changedKeys(before, item) {
  const now = snapshot(item);
  return KEYS.filter((k) => {
    // Never told: a product that was on the website first has details of its own.
    if (before?.[k] === undefined) return false;
    return k === 'details' ? !same(details(before[k]), details(now[k])) : !same(before[k], now[k]);
  });
}

// What was changed on the website since we last looked: the sale it made, the
// price somebody edited there. Ours wins where both changed.
export function received(before, there, item) {
  const out = { sent: { ...before }, delta: 0, price: null, said: [] };
  if (there.price > 0 && there.price !== before.price) {
    out.sent.price = there.price;
    if (item.price === before.price) {
      out.price = there.price;
      out.said.push(`Price changed to ₦${there.price.toLocaleString('en-NG')} on the website`);
    }
  }
  if (there.quantity != null && before.quantity != null && there.quantity !== before.quantity) {
    out.sent.quantity = there.quantity;
    out.delta = there.quantity - before.quantity;
  } else if (there.quantity == null && there.in_stock === false && before.quantity > 0) {
    // It doesn't count, and has just run out.
    out.sent.quantity = 0;
    out.delta = -item.quantity;
  }
  if (out.delta < 0) out.said.push(`${-out.delta} sold on the website`);
  if (out.delta > 0) out.said.push(`${out.delta} added on the website`);
  return out.said.length || !same(out.sent, before) ? out : null;
}

// ── ONE LISTING ON ONE WEBSITE ───────────────────────────────────────────────

const stateOf = (item) => (!item.listed ? 'hidden' : item.quantity > 0 ? 'live' : 'sold');

async function loadItem(cfg, pub) {
  const product = await db(cfg).one('products', `id=eq.${pub.product_id}&tenant_id=eq.${pub.tenant_id}&select=${PRODUCT}`);
  if (!product) return null;
  const version = product.template_id
    ? await db(cfg).one('listing_template_versions', `template_id=eq.${product.template_id}&version=eq.${product.template_version}&select=fields`)
    : null;
  return { product, item: itemFrom(cfg, product, version?.fields ?? []) };
}

// → what finish_publication() is told.
async function syncOne(cfg, site, pub) {
  const adapter = ADAPTERS[site.kind];
  let { product, item } = (await loadItem(cfg, pub)) ?? {};
  // Not finished yet, or put back to a draft: the website is left as it is.
  if (!product || (product.status === 'draft' && pub.enabled)) return {};

  if (!pub.external_id) {
    if (!pub.enabled) return { patch: { state: 'hidden' } };
    if (product.status !== 'active') return { patch: { state: stateOf(item) } };
    const made = await attempt('publish', () => adapter.publish(site, item));
    return { action: 'publish', patch: { ...made, state: stateOf(item), sent: snapshot(item) } };
  }

  let before = pub.sent ?? snapshot(item);
  const there = adapter.read ? await adapter.read(site, pub) : undefined;
  if (there === null) {
    // Somebody deleted it there on purpose. It isn't made again unless asked.
    return { action: 'received', detail: 'Deleted on the website', patch: { state: 'gone' } };
  }

  if (!pub.enabled) {
    await attempt('remove', () => adapter.remove(site, pub, item));
    return { action: 'remove', patch: { state: 'hidden', sent: { ...before, listed: false } } };
  }

  // Hidden on the website by hand: left hidden, and no longer sent.
  if (there?.listed === false && before.listed) {
    return { action: 'received', detail: 'Hidden on the website', patch: { state: 'hidden', enabled: false, sent: { ...before, listed: false } } };
  }

  const news = there && adapter.can.receive ? received(before, there, item) : null;
  if (news) {
    const ok = await db(cfg).rpc('receive_publication', {
      p_id: pub.id, p_lease: pub.lease, p_sent: news.sent, p_delta: news.delta,
      p_price: news.price, p_price_was: before.price, p_detail: news.said.join('. ') || null,
    });
    if (!ok) return null; // somebody else has it now
    before = news.sent;
    ({ product, item } = await loadItem(cfg, pub));
  }

  const changed = changedKeys(before, item);
  if (!changed.length) return { patch: { state: stateOf(item) } };
  const only = changed.every((k) => k === 'quantity');
  const action = only ? 'availability' : 'update';
  const made = await attempt(action, () => (only ? adapter.setAvailability : adapter.update).call(adapter, site, pub, item, changed));
  const sent = { ...before, ...Object.fromEntries(changed.map((k) => [k, snapshot(item)[k]])) };
  return { action, detail: SAID(changed), patch: { ...made, state: stateOf(item), sent } };
}

const WORDS = { title: 'name', description: 'description', price: 'price', images: 'photos', details: 'details', quantity: 'stock', listed: 'visibility' };
const SAID = (changed) => `Sent: ${changed.map((k) => WORDS[k]).join(', ')}`;

// Which action failed, for the history.
async function attempt(action, run) {
  try {
    return await run();
  } catch (err) {
    err.action = action;
    throw err;
  }
}

// ── THE RUN ──────────────────────────────────────────────────────────────────

// Cloudflare caps the calls one run may make, and the minute cron has other
// work in it. A listing with four photos is about fifteen.
const MAX_CALLS = 16;
const CALLS_EACH = 5; // ours, to the database

export async function syncWebsites(env, { max = MAX_CALLS } = {}) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin ??= originOf(null, cfg);
  cfg.siteCalls = 0;
  const out = { sent: 0, failed: 0 };
  const sites = new Map();

  while (cfg.siteCalls < max) {
    const [pub] = (await db(cfg).rpc('claim_publications', { p_limit: 1 })) ?? [];
    if (!pub) break;
    cfg.siteCalls += CALLS_EACH;

    const finish = (args) => db(cfg).rpc('finish_publication', { p_id: pub.id, p_lease: pub.lease, p_seen: pub.wanted, ...args });
    try {
      if (!sites.has(pub.connection_id)) {
        const row = await db(cfg).one('connections', `id=eq.${pub.connection_id}&tenant_id=eq.${pub.tenant_id}&select=${CONNECTION}`);
        sites.set(pub.connection_id, await openSite(cfg, row));
      }
      const site = sites.get(pub.connection_id);
      if (!site.credentials) throw new SiteError('auth', 'Connect the website again');
      const done = await syncOne(cfg, site, { ...pub, refs: pub.refs ?? {} });
      if (!done) continue;
      await finish({ p_patch: done.patch ?? {}, p_action: done.action ?? null, p_detail: done.detail ?? null });
      out.sent += 1;
    } catch (err) {
      out.failed += 1;
      const known = err instanceof SiteError;
      if (!known) console.error(`website sync ${pub.id}:`, err?.stack ?? err);
      const why = known ? err.message : 'Something went wrong on our side';
      // Gone between looking and writing: the next look will see it.
      await finish({ p_action: err.action ?? null, p_error: why, p_retry: !known || err.kind !== 'refused' });
      if (known && err.kind === 'auth') {
        await markBroken(cfg, sites.get(pub.connection_id), why);
        sites.delete(pub.connection_id);
      }
    }
  }
  return out.sent || out.failed ? out : null;
}

// Straight after something was saved, without making the person wait. If this
// doesn't get there, the cron does within the minute.
export function kickSites(env, ctx) {
  ctx?.waitUntil?.(syncWebsites(env).catch((err) => console.error('websites:', err?.message ?? err)));
}

// Everything for this website waits until the store connects it again, and the
// store is told once: only the one who moves it out of 'connected' says so.
export async function markBroken(cfg, connection, why) {
  const moved = await db(cfg).update('connections', `id=eq.${connection.id}&status=eq.connected`, { status: 'broken', last_error: why.slice(0, 300) });
  if (!moved.length) return;
  const tenant = await db(cfg).one('tenants', `id=eq.${connection.tenant_id}&select=id,name,whatsapp_number`);
  const to = chatId(tenant?.whatsapp_number);
  if (!to) return;
  await say(
    cfg, tenant, to,
    `⚠️ Your website *${connection.name}* stopped accepting updates from Vendwyze, so changes to your listings aren't reaching it.\n\nConnect it again here:\n${cfg.publicOrigin}/dashboard/websites`
  ).catch((err) => console.warn('store not told about its website:', err?.message ?? err));
}

// ── ONCE A DAY ───────────────────────────────────────────────────────────────

export const hookUrl = (cfg, id) => `${cfg.publicOrigin}/api/websites/hook/${id}`;

// Is each website still accepting us, and still telling us about its sales?
// WooCommerce switches that off by itself after a few failed deliveries. When
// it had, every listing there is looked at again for what we missed.
export async function checkWebsites(env, { now = new Date(), limit = 3 } = {}) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin ??= originOf(null, cfg);
  const before = new Date(now.getTime() - 20 * 3_600_000).toISOString();
  const rows = await db(cfg).select(
    'connections',
    `status=eq.connected&kind=in.(${Object.keys(ADAPTERS).join(',')})&checked_at=lt.${before}&select=${CONNECTION}&order=checked_at.asc&limit=${limit}`
  );
  for (const row of rows) {
    const patch = { checked_at: now.toISOString() };
    try {
      const site = await openSite(cfg, row);
      if (!site.credentials) throw new SiteError('auth', 'Connect the website again');
      const adapter = ADAPTERS[row.kind];
      await adapter.check(site);
      if (adapter.listen && (await adapter.listen(site, hookUrl(cfg, row.id), site.credentials.hook_secret))) {
        await db(cfg).rpc('recheck_publications', { p_connection: row.id });
      }
      patch.refs = site.refs;
      patch.last_error = null;
    } catch (err) {
      if (!(err instanceof SiteError)) throw err;
      if (err.kind === 'auth') await markBroken(cfg, row, err.message);
      patch.last_error = err.message.slice(0, 300);
    }
    await db(cfg).update('connections', `id=eq.${row.id}`, patch, { returning: false });
  }
  const old = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  await db(cfg).del('publication_attempts', `created_at=lt.${old}`);
  return rows.length;
}
