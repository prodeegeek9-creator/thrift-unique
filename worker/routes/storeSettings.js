import { require_ } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { normalizeNumber } from '../lib/phone.js';
import { DomainError, checkDomain, domainsReady, readHostname, removeDomain, targetFor } from '../lib/domains.js';

// The dashboard's Store page screen.
//
//   GET  /api/store-settings?tenant=     everything on it
//   POST /api/store-settings/save        { tenant, store, delivery }
//   POST /api/store-settings/domain      { tenant, hostname }
//   POST /api/store-settings/domain/check | /domain/remove   { tenant }
//
// Owners and managers look after the page. The domain is the owner's alone:
// it is their property, and may be an extra they pay for.

const EDITORS = ['owner', 'manager'];
const MAX_DELIVERY = 20;

export async function handleStoreSettings(request, env, path) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const rest = path.slice('/api/store-settings'.length);
  const get = rest === '' && request.method === 'GET';
  const action = request.method === 'POST' ? { '/save': save, '/domain': setDomain, '/domain/check': check, '/domain/remove': remove }[rest] : null;
  if (!get && !action) return json({ error: 'Not found' }, 404);

  const body = get ? { tenant: new URL(request.url).searchParams.get('tenant') } : await request.json().catch(() => ({}));
  let member;
  try {
    member = await requireMember(request, cfg, body?.tenant, {
      roles: get ? null : rest === '/save' ? EDITORS : ['owner'],
    });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  return get ? read(cfg, member.tenantId) : action(cfg, member, body);
}

const STORE_COLUMNS =
  'about,cover_url,address,city,state,hours,phone,email,instagram,delivery_note,seo_title,seo_description';

async function read(cfg, tenantId) {
  const [tenant, store, delivery, domain, feature, views, listing, bank] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=slug,logo_url,waha_status`),
    db(cfg).one('storefronts', `tenant_id=eq.${tenantId}&select=${STORE_COLUMNS}`),
    db(cfg).select('delivery_options', `tenant_id=eq.${tenantId}&select=kind,area,fee,eta&order=sort_order.asc`),
    db(cfg).one('storefront_domains', `tenant_id=eq.${tenantId}&select=hostname,status,problem`),
    db(cfg).one('tenant_features', `tenant_id=eq.${tenantId}&flag=eq.custom_domain&select=enabled`),
    db(cfg).rpc('store_view_stats', { target: tenantId, p_days: 7 }),
    db(cfg).one('products', `tenant_id=eq.${tenantId}&select=id`),
    db(cfg).one('payout_accounts', `tenant_id=eq.${tenantId}&select=tenant_id`),
  ]);
  const set = store ?? {};
  return json({
    store: { ...set, logo_url: tenant.logo_url },
    delivery: delivery ?? [],
    domain: {
      allowed: feature?.enabled === true,
      ready: domainsReady(cfg),
      target: targetFor(cfg, tenant.slug),
      ...(domain ?? { hostname: null, status: null, problem: null }),
    },
    views,
    // What the setup list on the overview ticks off.
    setup: {
      look: Boolean(tenant.logo_url),
      about: Boolean(set.about),
      contact: Boolean(set.city || set.address),
      delivery: Boolean(delivery?.length),
      listing: Boolean(listing),
      bank: Boolean(bank),
      whatsapp: tenant.waha_status === 'WORKING',
    },
  });
}

const LIMITS = { address: 200, city: 80, state: 40, hours: 120, seo_title: 70, seo_description: 170 };
const NAMES = {
  address: 'address', city: 'town or city', state: 'state', hours: 'opening hours', seo_title: 'search title',
  seo_description: 'search description',
};
const line = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

async function save(cfg, member, body) {
  const { tenantId } = member;
  const bad = (error) => json({ error }, 400);
  const given = body?.store ?? {};
  const store = {};

  const about = String(given.about ?? '').trim();
  if (about.length > 600) return bad('"About your store" is too long: 600 letters at most.');
  store.about = about || null;
  const note = String(given.delivery_note ?? '').trim();
  if (note.length > 400) return bad('The delivery note is too long: 400 letters at most.');
  store.delivery_note = note || null;
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = line(given[key]);
    if (value.length > max) return bad(`The ${NAMES[key]} is too long: ${max} letters at most.`);
    store[key] = value || null;
  }

  const phone = normalizeNumber(given.phone);
  if (phone === undefined) return bad('That phone number looks wrong. Type it like 0803 123 4567.');
  store.phone = phone;
  const email = line(given.email).toLowerCase();
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return bad('That email address looks wrong.');
  store.email = email || null;
  // "@adasthrift" and a pasted link are the same account.
  const instagram = line(given.instagram).replace(/^(https?:\/\/)?(www\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/[/?].*$/, '');
  if (instagram && !/^[A-Za-z0-9._]{1,30}$/.test(instagram)) return bad('That Instagram name looks wrong. Type it like @adasthrift.');
  store.instagram = instagram || null;

  // A picture is a path in the store's own folder, or the one already there.
  const [tenant, before] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=logo_url`),
    db(cfg).one('storefronts', `tenant_id=eq.${tenantId}&select=cover_url`),
  ]);
  for (const [key, was] of [['logo_url', tenant?.logo_url], ['cover_url', before?.cover_url]]) {
    const path = given[key] || null;
    const ours = typeof path === 'string' && !path.includes('..') && path.length <= 300 && path.startsWith(`${tenantId}/`);
    if (path && !ours && path !== was) return bad('That picture is not yours. Add it again.');
    store[key] = path;
  }

  const rows = Array.isArray(body?.delivery) ? body.delivery : [];
  if (rows.length > MAX_DELIVERY) return bad(`Up to ${MAX_DELIVERY} delivery areas.`);
  const delivery = [];
  for (const row of rows) {
    const area = line(row?.area);
    if (area.length < 2 || area.length > 80) return bad('Each delivery line needs an area, e.g. Lagos Mainland.');
    const eta = line(row.eta);
    if (eta.length > 60) return bad(`The time for ${area} is too long.`);
    const fee = row.fee == null || row.fee === '' ? null : Math.round(Number(row.fee) * 100) / 100;
    if (fee !== null && !(fee >= 0 && fee < 1e8)) return bad(`The fee for ${area} should be a number, e.g. 2500.`);
    delivery.push({ kind: row.kind === 'pickup' ? 'pickup' : 'delivery', area, fee, eta: eta || null });
  }

  await db(cfg).rpc('save_storefront', { p_tenant: tenantId, p_actor: member.userId, p_store: store, p_delivery: delivery });
  return json({ ok: true });
}

// ── The domain ───────────────────────────────────────────────────────────────

const rowOf = (cfg, tenantId) =>
  db(cfg).one('storefront_domains', `tenant_id=eq.${tenantId}&select=tenant_id,hostname,status,cloudflare_id`);

// Why this store can't have one, or null.
async function refusal(cfg, tenantId) {
  const feature = await db(cfg).one('tenant_features', `tenant_id=eq.${tenantId}&flag=eq.custom_domain&select=enabled`);
  if (feature?.enabled !== true) return json({ error: 'Your own domain is an extra. Message us to add it to your plan.' }, 403);
  if (!domainsReady(cfg)) return json({ error: "Own domains aren't open yet. We'll tell you when they are." }, 503);
  return null;
}

const COULD_NOT = { error: "We couldn't reach the domain service. Try again in a minute." };

async function setDomain(cfg, { tenantId }, body) {
  const no = await refusal(cfg, tenantId);
  if (no) return no;
  let hostname;
  try {
    ({ hostname } = readHostname(cfg, body?.hostname));
  } catch (err) {
    if (err instanceof DomainError) return json({ error: err.message }, 400);
    throw err;
  }
  const before = await rowOf(cfg, tenantId);
  if (before && before.hostname !== hostname) {
    try {
      await removeDomain(cfg, before);
    } catch (err) {
      console.error('store domain not removed:', before.hostname, err?.message ?? err);
      return json(COULD_NOT, 502);
    }
  }
  await db(cfg).insert('storefront_domains', { tenant_id: tenantId, hostname }, { onConflict: 'tenant_id', returning: false });
  return json({ ok: true, hostname });
}

async function check(cfg, { tenantId }) {
  const no = await refusal(cfg, tenantId);
  if (no) return no;
  const [row, tenant] = await Promise.all([rowOf(cfg, tenantId), db(cfg).one('tenants', `id=eq.${tenantId}&select=slug`)]);
  if (!row) return json({ error: 'Add your domain first.' }, 404);
  try {
    return json({ ok: true, ...(await checkDomain(cfg, row, tenant.slug)) });
  } catch (err) {
    console.error('store domain:', row.hostname, err?.message ?? err);
    return json(COULD_NOT, 502);
  }
}

async function remove(cfg, { tenantId }) {
  const row = await rowOf(cfg, tenantId);
  if (!row) return json({ ok: true });
  try {
    await removeDomain(cfg, row);
  } catch (err) {
    console.error('store domain not removed:', row.hostname, err?.message ?? err);
    return json(COULD_NOT, 502);
  }
  return json({ ok: true });
}
