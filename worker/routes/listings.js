import { require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { postToStatus } from './waha.js';
import { makePaymentLink } from '../lib/paylinks.js';
import { normalizeNumber } from '../lib/phone.js';
import { parsePrice } from '../lib/bot.js';
import { saveListing } from '../lib/saveListing.js';
import { refusalIn } from '../lib/limits.js';
import { kickJobs } from '../lib/jobs.js';
import { checkAttributes } from '../../shared/templates.js';

// Listing actions that need the Worker.
//
// POST /api/listings/save { tenant, id?, template_id?, title, price, … }
// POST /api/listings/state { tenant, id, state: 'sold' | 'archived' }
// POST /api/listings/status { tenant, id }
// POST /api/listings/payment-link { tenant, id, price? }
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
  if (rest === '/status' && request.method === 'POST') return postStatus(request, env);
  if (rest === '/payment-link' && request.method === 'POST') return paymentLink(request, env);
  return json({ error: 'Not found' }, 404);
}

const MAX_PHOTOS = 4;
const MAX_VIDEOS = 1;
const MAX_QUANTITY = 9999;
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
  // Higher than the bot's limit: a house is a listing too.
  const price = Math.round(Number(body.price) * 100) / 100;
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
  if (body.quantity != null) {
    quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return bad('Enter how many you have, e.g. 1.');
    if (existing && !['active', 'draft'].includes(existing.status)) return bad("This listing isn't live, so it has no stock to change.", 409);
  }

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

// Sold somewhere else, or taken down. Archived rather than deleted: an order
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
  }[body.state];
  if (!patch) return json({ error: 'Bad state' }, 400);

  const existing = await db(cfg).one('products', `id=eq.${id}&tenant_id=eq.${member.tenantId}&select=status`);
  if (!existing) return json({ error: 'No such listing' }, 404);
  if (existing.status === body.state) return json({ ok: true });
  if (body.state === 'sold' && existing.status !== 'active') {
    return json({ error: 'Only a live listing can be marked as sold.' }, 409);
  }

  await saveListing(cfg, member.tenantId, patch, { id, actor: member.userId });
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
    db(cfg).one('products', `id=eq.${id}&tenant_id=eq.${tenantId}&select=id,public_code,price,status`),
  ]);
  if (!product) return json({ error: 'No such listing' }, 404);
  if (product.status !== 'active') return json({ error: 'Only live listings can be paid for.' }, 409);
  if (tenant?.status !== 'active') {
    return json({ error: 'Your store is waiting for approval. Payments open once it is live.' }, 409);
  }

  const price =
    body?.price == null || body.price === '' ? Number(product.price) : parsePrice(String(body.price));
  if (price == null) return json({ error: 'Enter a price, e.g. 30000 or 30k.' }, 400);

  // For one buyer: only this number can pay it (lib/paylinks.js).
  const phone = normalizeNumber(body?.phone);
  if (!phone) return json({ error: "Enter the buyer's WhatsApp number, e.g. 08031234567. Only they will be able to pay." }, 400);

  const url = await makePaymentLink(cfg, product, price, { phone });
  return json({ ok: true, url, price, buyer_last4: phone.slice(-4) });
}
