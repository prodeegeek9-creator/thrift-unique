import { require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { postToStatus } from './waha.js';
import { makePaymentLink } from '../lib/paylinks.js';
import { normalizeNumber } from '../lib/phone.js';
import { parsePrice } from '../lib/bot.js';
import { MAX_OPTIONS, MAX_QUANTITY, adjustStock, optionsOf, priceOfOption } from '../lib/stock.js';
import { saveListing } from '../lib/saveListing.js';
import { refusalIn } from '../lib/limits.js';
import { kickJobs } from '../lib/jobs.js';
import { checkAttributes } from '../../shared/templates.js';

// Listing actions that need the Worker.
//
// POST /api/listings/save { tenant, id?, template_id?, title, price, … }
// POST /api/listings/state { tenant, id, state: 'sold' | 'archived' | 'active', quantity? }
// POST /api/listings/stock { tenant, id, variant?, delta | set, expect? }
// POST /api/listings/stock-settings { tenant, low_stock_at, alert_whatsapp }
// POST /api/listings/status { tenant, id }
// POST /api/listings/payment-link { tenant, id, variant?, price? }
//
// Saving goes through here so a listing is checked against its template, and
// the activity log and the jobs it needs are written with it
// (lib/saveListing.js).
//
// Posting a listing to the store's WhatsApp Status, for items added from the
// dashboard (the bot does it by itself for items listed over WhatsApp), or to
// post one again. Through the Worker because it uses the store's WAHA session,
// whose key the browser never holds. Anybody who can list can post.

const ROLES = ['owner', 'manager', 'staff'];

export async function handleListings(request, env, path, ctx) {
  const rest = path.slice('/api/listings'.length) || '/';
  if (rest === '/save' && request.method === 'POST') return save(request, env, ctx);
  if (rest === '/state' && request.method === 'POST') return setState(request, env);
  if (rest === '/stock' && request.method === 'POST') return changeStock(request, env);
  if (rest === '/stock-settings' && request.method === 'POST') return saveStockSettings(request, env);
  if (rest === '/status' && request.method === 'POST') return postStatus(request, env);
  if (rest === '/payment-link' && request.method === 'POST') return paymentLink(request, env);
  return json({ error: 'Not found' }, 404);
}

const MAX_PHOTOS = 4;
const MAX_VIDEOS = 1;
const MAX_PRICE = 9_999_999_999; // products.price is numeric(12,2)
const CONDITIONS = ['brand_new', 'excellent', 'good', 'fair'];
const ID = /^[0-9a-f-]{36}$/i;

async function save(request, env, ctx) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const body = await request.json().catch(() => ({}));
  const tenantId = body?.tenant;
  const id = body?.id ?? null;

  let member;
  try {
    member = await requireMember(request, cfg, tenantId, { roles: ROLES });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  const bad = (error, status = 400, extra = {}) => json({ error, ...extra }, status);
  if (id !== null && !ID.test(id)) return bad('Bad listing');
  if (body.template_id != null && !ID.test(body.template_id)) return bad('Pick what kind of item it is.');

  const [existing, template] = await Promise.all([
    id
      ? db(cfg).one('products', `id=eq.${id}&tenant_id=eq.${tenantId}&select=id,status,condition,images,videos,template_id,attributes`)
      : null,
    // Everybody's, or this store's own.
    body.template_id
      ? db(cfg).one(
          'listing_templates',
          `id=eq.${body.template_id}&or=(tenant_id.is.null,tenant_id.eq.${tenantId})&select=id,version,uses_condition,active`
        )
      : null,
  ]);
  if (id && !existing) return bad('No such listing', 404);
  // One switched off since stays usable for the listings that have it.
  if (body.template_id && !(template && (template.active || existing?.template_id === template.id))) {
    return bad('That kind of listing is no longer available. Pick another.', 409);
  }

  const title = String(body.title ?? '').trim().replace(/\s+/g, ' ');
  if (!title) return bad('Give the item a name.');
  if (title.length > 120) return bad('The name is too long: 120 letters at most.');
  const description = String(body.description ?? '').trim();
  if (description.length > 2000) return bad('The description is too long.');
  // The section of the store's page it goes in. Left out by a page that was
  // open since before there were any: kept as it is.
  const category = body.category === undefined ? undefined : String(body.category ?? '').trim().replace(/\s+/g, ' ');
  if (category?.length > 40) return bad('The category is too long: 40 letters at most.');
  const options = optionsFrom(body, existing);
  if (options?.error) return bad(options.error);

  // Higher than the bot's limit: a house is a listing too. With a price on
  // every option there is none to ask for: the lowest is shown.
  const lowest = options?.list.length && options.list.every((o) => o.price != null) ? Math.min(...options.list.map((o) => o.price)) : null;
  const price = lowest ?? Math.round(Number(body.price) * 100) / 100;
  if (!(price > 0) || price > MAX_PRICE) return bad('Enter a price, e.g. 35000 or 35k.');

  // A photo is a path in the store's own folder. Anything else would show
  // another store's file, or somebody else's server, on this store's page.
  const ours = (path) => typeof path === 'string' && !path.includes('..') && path.startsWith(`${tenantId}/`);
  const before = existing?.images ?? [];
  const images = Array.isArray(body.images) ? [...new Set(body.images)] : [];
  if (!images.length) return bad('Add at least one photo.');
  if (images.length > Math.max(MAX_PHOTOS, before.length)) return bad(`Up to ${MAX_PHOTOS} photos.`);
  if (!images.every((p) => ours(p) || before.includes(p))) return bad('One of those photos is not yours. Add it again.');

  // Left out by a page that was open since before videos: kept as they are.
  const hadVideos = existing?.videos ?? [];
  const videos = Array.isArray(body.videos) ? [...new Set(body.videos)] : hadVideos;
  if (videos.length > Math.max(MAX_VIDEOS, hadVideos.length)) return bad('One video for each listing.');
  if (!videos.every((p) => ours(p) || hadVideos.includes(p))) return bad('That video is not yours. Add it again.');

  const usesCondition = template ? template.uses_condition : true;
  const condition = usesCondition ? body.condition ?? existing?.condition ?? 'good' : null;
  if (usesCondition && !CONDITIONS.includes(condition)) return bad('Pick a condition.');

  let attributes = {};
  if (template) {
    const version = await db(cfg).one(
      'listing_template_versions',
      `template_id=eq.${template.id}&version=eq.${template.version}&select=fields`
    );
    const fields = version?.fields ?? [];
    const checked = checkAttributes(fields, body.attributes ?? {});
    const stored = existing?.attributes ?? {};
    const foreign = fields.find(
      (f) => ['image', 'video'].includes(f.type) && checked.attributes[f.key] && !ours(checked.attributes[f.key]) && checked.attributes[f.key] !== stored[f.key]
    );
    if (foreign) checked.problems.push({ key: foreign.key, message: `Add the ${foreign.type === 'image' ? 'photo' : 'video'} for “${foreign.label}” again.` });
    if (checked.problems.length) return bad(checked.problems[0].message, 400, { problems: checked.problems });
    // Answers to a field since taken out of this template are kept, in case it
    // comes back.
    const gone =
      existing?.template_id === template.id
        ? Object.fromEntries(Object.entries(stored).filter(([key]) => !fields.some((f) => f.key === key)))
        : {};
    attributes = { ...gone, ...checked.attributes };
  }

  // Stock is only sent when it was changed, with the number it was changed
  // from: one may have sold while the form was open.
  let quantity;
  if (body.quantity != null && !options?.list.length) {
    quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return bad('Enter how many you have, e.g. 1.');
    if (existing && !['active', 'draft'].includes(existing.status)) return bad("This listing isn't live, so it has no stock to change.", 409);
  }

  // When to warn about this one; null for the store's usual.
  const level = body.low_stock_at;
  if (level != null && !(Number.isInteger(level) && level >= 0 && level <= MAX_QUANTITY)) return bad('Enter the stock level to warn you at, e.g. 3.');

  // A draft goes live only when the seller says so.
  const publish = body.publish === true && existing?.status === 'draft';

  const allow = body.allow_negotiation === true;
  const fields = {
    title,
    description: description || null,
    ...(category === undefined ? {} : { category: category || null }),
    price,
    condition,
    images,
    videos,
    ...(publish ? { status: 'active' } : {}),
    allow_negotiation: allow,
    template_id: template?.id ?? null,
    template_version: template?.version ?? null,
    attributes,
    ...(quantity != null ? { quantity_available: quantity } : {}),
    ...(level !== undefined ? { low_stock_at: level } : {}),
    ...(options ? { variants: options.list, variant_label: options.label, removed_variants: options.removed } : {}),
  };

  const post = (!id || publish) && body.post_status === true;
  let product;
  try {
    product = await saveListing(cfg, tenantId, fields, {
      id,
      actor: member.userId,
      expectQuantity: id && quantity != null && Number.isInteger(body.expect_quantity) ? body.expect_quantity : null,
      jobs: post ? [{ kind: 'status.post', max_attempts: 3 }] : [],
    });
  } catch (err) {
    const refused = refusalIn(err);
    if (refused) return bad(refused.message, 409, { reason: refused.hint });
    if (err?.status === 404) return bad('No such listing', 404);
    throw err;
  }
  if (post) kickJobs(env, ctx);

  return json({ ok: true, id: product.id, public_code: product.public_code, posting: post });
}

// The form's options, checked. null when the page sent none (one open since
// before options, or a listing without them): they are kept as they are.
//   variants          the whole list, as it should be
//   removed_variants  the ids the person took out, so that one added by
//                     somebody else meanwhile isn't lost without a word
function optionsFrom(body, existing) {
  if (!Array.isArray(body.variants)) return null;
  if (body.variants.length > MAX_OPTIONS) return { error: `Up to ${MAX_OPTIONS} options.` };
  const removed = (Array.isArray(body.removed_variants) ? body.removed_variants : []).filter((v) => ID.test(v));
  const list = [];
  for (const v of body.variants) {
    const name = String(v?.name ?? '').trim().replace(/\s+/g, ' ');
    if (!name) return { error: 'Give each option a name, e.g. Large.' };
    if (name.length > 60) return { error: `“${name.slice(0, 20)}…” is too long: 60 letters at most.` };
    if (list.some((o) => o.name.toLowerCase() === name.toLowerCase())) return { error: `“${name}” is there twice.` };
    const id = v.id ?? null;
    if (id !== null && (!existing || !ID.test(id))) return { error: 'Bad option' };
    const price = v.price == null || v.price === '' ? null : Math.round(Number(v.price) * 100) / 100;
    if (price !== null && (!(price > 0) || price > MAX_PRICE)) return { error: `Check the price for “${name}”.` };
    // Left out for one whose stock wasn't touched.
    const quantity = v.quantity == null && id ? null : Number(v.quantity);
    if (quantity !== null && (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY)) return { error: `Enter how many “${name}” you have, e.g. 3.` };
    list.push({
      ...(id ? { id } : {}), name, price,
      ...(quantity !== null ? { quantity, ...(id && Number.isInteger(v.expect) ? { expect: v.expect } : {}) } : {}),
    });
  }
  if (list.length && list.every((o) => o.quantity === 0) && existing?.status !== 'sold') {
    return { error: 'Say how many you have of at least one option. If they have all gone, mark the listing as sold.' };
  }
  const label = String(body.variant_label ?? '').trim().replace(/\s+/g, ' ').slice(0, 30);
  return { list, removed, label: list.length ? label || 'Option' : null };
}

// Sold somewhere else, taken down, or back on sale. Archived rather than deleted: an order
// needs the item it was for.
async function setState(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const body = await request.json().catch(() => ({}));
  const id = String(body?.id ?? '');

  let member;
  try {
    member = await requireMember(request, cfg, body?.tenant, { roles: ROLES });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  if (!ID.test(id)) return json({ error: 'Bad listing' }, 400);
  const patch = {
    sold: { status: 'sold', sold_at: new Date().toISOString(), quantity_available: 0 },
    archived: { status: 'archived' },
    active: { status: 'active', sold_at: null },
  }[body.state];
  if (!patch) return json({ error: 'Bad state' }, 400);

  const existing = await db(cfg).one('products', `id=eq.${id}&tenant_id=eq.${member.tenantId}&select=status,quantity_available,variant_label`);
  if (!existing) return json({ error: 'No such listing' }, 404);
  if (existing.status === body.state) return json({ ok: true });
  if (body.state === 'sold' && existing.status !== 'active') {
    return json({ error: 'Only a live listing can be marked as sold.' }, 409);
  }

  if (body.state === 'active') {
    if (existing.status !== 'archived') return json({ error: 'Add stock to put this back on sale.' }, 409);
    if (existing.quantity_available < 1) {
      if (existing.variant_label) return json({ error: 'None of its options has stock. Open it, set how many you have, then put it back on sale.' }, 409);
      const quantity = Number(body.quantity ?? 1);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return json({ error: 'Enter how many you have, e.g. 1.' }, 400);
      patch.quantity_available = quantity;
    }
  }

  try {
    await saveListing(cfg, member.tenantId, patch, { id, actor: member.userId });
  } catch (err) {
    const refused = refusalIn(err);
    if (refused) return json({ error: refused.message, reason: refused.hint }, 409);
    throw err;
  }
  return json({ ok: true });
}

// So many more, fewer, or exactly so many. A sold-out listing given stock goes
// back on sale.
async function changeStock(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const body = await request.json().catch(() => ({}));
  let member;
  try {
    member = await requireMember(request, cfg, body?.tenant, { roles: ROLES });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  const { id, variant = null, delta = null, set = null } = body;
  if (!ID.test(String(id ?? '')) || (variant !== null && !ID.test(variant))) return json({ error: 'Bad listing' }, 400);
  const n = set ?? delta;
  const ok = (set === null) !== (delta === null) && Number.isInteger(n) && Math.abs(n) <= MAX_QUANTITY && (set === null ? n !== 0 : n >= 0);
  if (!ok) return json({ error: 'Enter a number, e.g. 5.' }, 400);
  try {
    const product = await adjustStock(cfg, member.tenantId, id, {
      variantId: variant, delta, set, reason: delta > 0 ? 'restock' : 'count', actor: member.userId,
      expect: Number.isInteger(body.expect) ? body.expect : null,
    });
    return json({ ok: true, quantity: product.quantity_available, status: product.status });
  } catch (err) {
    const refused = refusalIn(err);
    if (refused) return json({ error: refused.message, reason: refused.hint }, 409);
    if (err?.status === 404) return json({ error: 'No such listing' }, 404);
    throw err;
  }
}

// When a store is warned, and whether on WhatsApp.
async function saveStockSettings(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const body = await request.json().catch(() => ({}));
  let member;
  try {
    member = await requireMember(request, cfg, body?.tenant, { roles: ['owner', 'manager'] });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  const level = body.low_stock_at;
  if (!Number.isInteger(level) || level < 0 || level > MAX_QUANTITY) return json({ error: 'Enter a number, e.g. 2.' }, 400);
  await db(cfg).insert(
    'inventory_settings',
    { tenant_id: member.tenantId, low_stock_at: level, alert_whatsapp: body.alert_whatsapp !== false, updated_at: new Date().toISOString() },
    { onConflict: 'tenant_id', merge: true }
  );
  return json({ ok: true });
}

async function postStatus(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin = originOf(request, cfg);

  const body = await request.json().catch(() => ({}));
  const tenantId = body?.tenant;
  const id = String(body?.id ?? '');

  try {
    await requireMember(request, cfg, tenantId, { roles: ROLES });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: 'Bad listing' }, 400);

  const [tenant, product] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=id,slug,name,status,waha_session,waha_status`),
    db(cfg).one(
      'products',
      `id=eq.${id}&tenant_id=eq.${tenantId}&select=id,public_code,title,price,condition,images,status`
    ),
  ]);
  if (!product) return json({ error: 'No such listing' }, 404);

  // Each refusal says what to do about it, because the button is the only
  // place the seller will find out.
  if (product.status !== 'active') return json({ error: 'Only live listings can be posted.' }, 409);
  if (tenant.status !== 'active') {
    return json({ error: 'Your store is waiting for approval. Posting opens once it is live.' }, 409);
  }
  if (!tenant.waha_session || tenant.waha_status !== 'WORKING') {
    return json({ error: 'Link your WhatsApp in Channels first.' }, 409);
  }
  if (!product.images?.length) return json({ error: 'Add a photo first. Status posts need one.' }, 409);

  const posted = await postToStatus(cfg, tenant, product);
  if (!posted) return json({ error: "WhatsApp didn't accept that post. Try again in a minute." }, 502);
  return json({ ok: true, posted: true });
}

// A link a store sends a buyer in chat, at a price they agreed there (or the
// listed price), which opens a checkout for exactly that. Anybody who can list
// can make one.
async function paymentLink(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin = originOf(request, cfg);
  if (!cfg.tokenSecret || !cfg.paystackKey) {
    return json({ error: "Online payment isn't set up yet." }, 503);
  }

  const body = await request.json().catch(() => ({}));
  const tenantId = body?.tenant;
  const id = String(body?.id ?? '');

  try {
    await requireMember(request, cfg, tenantId, { roles: ROLES });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: 'Bad listing' }, 400);

  const [tenant, product] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=id,status`),
    db(cfg).one('products', `id=eq.${id}&tenant_id=eq.${tenantId}&select=id,public_code,price,status,variant_label`),
  ]);
  if (!product) return json({ error: 'No such listing' }, 404);
  if (product.status !== 'active') return json({ error: 'Only live listings can be paid for.' }, 409);
  if (tenant?.status !== 'active') {
    return json({ error: 'Your store is waiting for approval. Payments open once it is live.' }, 409);
  }

  const options = product.variant_label ? await optionsOf(cfg, id) : [];
  const option = options.find((o) => o.id === body?.variant) ?? null;
  if (options.length && !option) return json({ error: `Choose which ${product.variant_label.toLowerCase()} the link is for.` }, 400);
  if (option && option.quantity < 1) return json({ error: `${option.name} has sold out.` }, 409);

  const price =
    body?.price == null || body.price === '' ? priceOfOption(product, option) : parsePrice(String(body.price));
  if (price == null) return json({ error: 'Enter a price, e.g. 30000 or 30k.' }, 400);

  // For one buyer: only this number can pay it (lib/paylinks.js).
  const phone = normalizeNumber(body?.phone);
  if (!phone) return json({ error: "Enter the buyer's WhatsApp number, e.g. 08031234567. Only they will be able to pay." }, 400);

  const url = await makePaymentLink(cfg, product, price, { phone, variant: option });
  return json({ ok: true, url, price, buyer_last4: phone.slice(-4) });
}
