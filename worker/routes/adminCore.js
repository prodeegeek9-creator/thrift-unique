import { db, SupabaseError } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { audit } from '../lib/operator.js';
import { loadPlans, planOf } from '../lib/plans.js';
import { entitlements } from '../lib/limits.js';
import { checkTemplate } from '../../shared/templates.js';

// The console's editors for what the platform sells and how listings are
// shaped: plans, add-ons, one store's allowances, templates, and the jobs that
// failed. routes/admin.js has already checked who is asking, and that a POST
// comes from an owner.

const MONEY_MAX = 10_000_000;
const COUNT_MAX = 1_000_000;
const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const bad = (error, status = 400) => json({ error }, status);

// A blank is "not set"; anything else has to be a number in range.
function amount(value, { min = 0, max = MONEY_MAX, whole = false } = {}) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max && (!whole || Number.isInteger(n)) ? n : NaN;
}

// { meter: n }, leaving out blanks. null if one isn't a whole number.
function counts(input, meters, min) {
  const out = {};
  for (const m of meters) {
    const n = amount(input?.[m.key], { min, max: COUNT_MAX, whole: true });
    if (Number.isNaN(n)) return null;
    if (n != null) out[m.key] = n;
  }
  return out;
}

const idFor = (name) =>
  text(name, 40).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 30);

const knownFeatures = (catalog, list) =>
  catalog.features.map((f) => f.key).filter((key) => Array.isArray(list) && list.includes(key));

export async function listPlans(cfg) {
  const [catalog, tenants, addons] = await Promise.all([
    loadPlans(cfg, { fresh: true }),
    db(cfg).select('tenants', 'select=tier,plan_price'),
    db(cfg).select('tenant_addons', 'select=addon'),
  ]);
  const count = (rows, key, id) => rows.filter((r) => r[key] === id).length;
  return json({
    ...catalog,
    plans: catalog.plans.map((p) => ({
      ...p,
      stores: count(tenants, 'tier', p.id),
      // The ones a price change reaches: the rest have their own price.
      stores_at_price: tenants.filter((t) => t.tier === p.id && t.plan_price == null).length,
    })),
    addons: catalog.addons.map((a) => ({ ...a, stores: count(addons, 'addon', a.id) })),
  });
}

export async function savePlan(request, cfg, op) {
  const body = await request.json().catch(() => ({}));
  const catalog = await loadPlans(cfg, { fresh: true });
  const before = body.id ? planOf(body.id) : null;
  if (body.id && !before) return bad('No such plan', 404);

  const name = text(body.name, 41);
  if (name.length < 2 || name.length > 40) return bad('Give the plan a name, up to 40 letters.');
  const id = before?.id ?? idFor(name);
  if (id.length < 2) return bad('Use at least two letters in the name.');
  if (catalog.plans.some((p) => p.id !== before?.id && (p.id === id || p.name.toLowerCase() === name.toLowerCase()))) {
    return bad('Another plan already has that name.', 409);
  }

  const price = amount(body.price, { min: 1 });
  if (Number.isNaN(price)) return bad('The price is an amount in naira.');
  const commission = amount(body.commission_pct, { max: 100 });
  if (commission == null || Number.isNaN(commission)) return bad('Commission is a percentage between 0 and 100.');
  const onSale = body.on_sale === true;
  if (onSale && price == null) return bad('Set a price before putting the plan on sale.');
  if (!onSale && !catalog.plans.some((p) => p.on_sale && p.id !== id)) {
    return bad('At least one plan has to stay on sale, or nobody can sign up.', 409);
  }
  if (price == null && before) {
    const paying = await db(cfg).one('tenants', `or=(tier.eq.${id},next_tier.eq.${id})&plan_price=is.null&select=id`);
    if (paying) return bad('Stores are paying this price. Move them to another plan first.', 409);
  }
  const limits = counts(body.limits, catalog.meters, 0);
  if (!limits) return bad('Limits are whole numbers. Leave one blank for no limit.');
  const rank = amount(body.rank, { min: 1, max: 10_000, whole: true });
  if (Number.isNaN(rank)) return bad('The order is a whole number.');
  if (rank != null && catalog.plans.some((p) => p.id !== id && p.rank === rank)) {
    return bad('Another plan has that place in the order.', 409);
  }

  const plan = {
    id,
    name,
    summary: text(body.summary, 300),
    highlights: (Array.isArray(body.highlights) ? body.highlights : []).map((h) => text(h, 120)).filter(Boolean).slice(0, 12),
    coming_soon: text(body.coming_soon, 200) || null,
    price,
    commission_pct: Math.round(commission * 100) / 100,
    commission_negotiable: body.commission_negotiable === true,
    rank,
    on_sale: onSale,
    features: knownFeatures(catalog, body.features),
    limits,
  };
  await db(cfg).rpc('save_plan', { p_plan: plan });
  await loadPlans(cfg, { fresh: true });
  await audit(cfg, op.userId, before ? 'plan.update' : 'plan.create', { subject: id, detail: { from: before, to: plan } });
  return json({ ok: true, id });
}

export async function saveAddon(request, cfg, op) {
  const body = await request.json().catch(() => ({}));
  const catalog = await loadPlans(cfg, { fresh: true });
  const before = body.id ? catalog.addons.find((a) => a.id === body.id) : null;
  if (body.id && !before) return bad('No such add-on', 404);

  const name = text(body.name, 61);
  if (name.length < 2 || name.length > 60) return bad('Give the add-on a name, up to 60 letters.');
  const id = before?.id ?? idFor(name);
  if (id.length < 2) return bad('Use at least two letters in the name.');
  if (!before && catalog.addons.some((a) => a.id === id)) return bad('Another add-on already has that name.', 409);
  const price = amount(body.price);
  if (Number.isNaN(price)) return bad('The price is an amount in naira.');
  const limits = counts(body.limits, catalog.meters, 0);
  if (!limits) return bad('What it adds is a whole number.');
  const features = knownFeatures(catalog, body.features);
  if (!features.length && !Object.values(limits).some(Boolean)) return bad('Pick what the add-on gives: a feature, or more of something.');

  const addon = { id, name, description: text(body.description, 300), price, active: body.active !== false, features, limits };
  await db(cfg).rpc('save_addon', { p_addon: addon });
  await loadPlans(cfg, { fresh: true });
  await audit(cfg, op.userId, before ? 'addon.update' : 'addon.create', { subject: id, detail: { from: before, to: addon } });
  return json({ ok: true, id });
}

// ── ONE STORE ────────────────────────────────────────────────────────────────

export async function storeEntitlements(cfg, tenantId) {
  const found = await entitlements(cfg, tenantId);
  return found ? json(found) : bad('No such tenant', 404);
}

// { addon, quantity, price? }. Quantity 0 takes it away. The price is what
// this store pays for each; left out, the add-on's own.
export async function setStoreAddon(request, cfg, op, tenantId) {
  const body = await request.json().catch(() => ({}));
  const catalog = await loadPlans(cfg, { fresh: true });
  const addon = catalog.addons.find((a) => a.id === body.addon);
  if (!addon) return bad('No such add-on', 404);
  const quantity = amount(body.quantity, { max: 1000, whole: true });
  if (quantity == null || Number.isNaN(quantity)) return bad('How many? 0 takes it away.');
  const price = amount(body.price) ?? addon.price;
  if (Number.isNaN(price)) return bad('The price is an amount in naira, 0 for free.');
  if (quantity > 0 && price == null) return bad('This add-on has no price yet. Enter what this store pays, 0 for free.');
  if (!(await db(cfg).one('tenants', `id=eq.${tenantId}&select=id`))) return bad('No such tenant', 404);

  await db(cfg).rpc('set_tenant_addon', { target: tenantId, p_addon: addon.id, p_quantity: quantity, p_price: price ?? 0 });
  await audit(cfg, op.userId, 'tenant.addon', { tenantId, subject: addon.id, detail: { quantity, price } });
  return json({ ok: true });
}

// { meter, allowance } sets this store's own limit (null for none);
// { meter, reset: true } goes back to the plan's; { meter, topup } gives
// extra units that last until used.
export async function setStoreLimit(request, cfg, op, tenantId) {
  const body = await request.json().catch(() => ({}));
  const catalog = await loadPlans(cfg);
  const meter = catalog.meters.find((m) => m.key === body.meter);
  if (!meter) return bad('No such limit', 404);
  if (!(await db(cfg).one('tenants', `id=eq.${tenantId}&select=id`))) return bad('No such tenant', 404);

  let detail;
  if (body.topup !== undefined) {
    const quantity = amount(body.topup, { min: 1, max: COUNT_MAX, whole: true });
    if (quantity == null || Number.isNaN(quantity)) return bad('How many to add? A whole number.');
    if (meter.kind !== 'monthly') return bad('Only monthly allowances can be topped up. Change the limit instead.');
    await db(cfg).insert(
      'usage_topups',
      { tenant_id: tenantId, meter: meter.key, quantity, remaining: quantity, note: text(body.note, 200) || null },
      { returning: false }
    );
    detail = { topup: quantity };
  } else if (body.reset === true) {
    await db(cfg).del('tenant_limits', `tenant_id=eq.${tenantId}&meter=eq.${meter.key}`);
    detail = { reset: true };
  } else {
    const allowance = amount(body.allowance, { max: COUNT_MAX, whole: true });
    if (Number.isNaN(allowance)) return bad('The limit is a whole number. Leave it blank for no limit.');
    await db(cfg).insert(
      'tenant_limits',
      { tenant_id: tenantId, meter: meter.key, allowance },
      { onConflict: 'tenant_id,meter', merge: true, returning: false }
    );
    detail = { allowance };
  }
  await audit(cfg, op.userId, 'tenant.limit', { tenantId, subject: meter.key, detail });
  return json({ ok: true });
}

// ── TEMPLATES ────────────────────────────────────────────────────────────────

export async function listTemplates(cfg) {
  const [templates, versions] = await Promise.all([
    db(cfg).select(
      'listing_templates',
      'tenant_id=is.null&select=id,name,uses_condition,title_example,active,version,sort_order,updated_at&order=sort_order.asc'
    ),
    db(cfg).select('listing_template_versions', 'select=template_id,version,fields'),
  ]);
  return json(
    templates.map((t) => ({
      ...t,
      fields: versions.find((v) => v.template_id === t.id && v.version === t.version)?.fields ?? [],
    }))
  );
}

export async function saveTemplate(request, cfg, op) {
  const body = await request.json().catch(() => ({}));
  if (body.id != null && !/^[0-9a-f-]{36}$/i.test(body.id)) return bad('No such template', 404);
  const { template, error } = checkTemplate(body);
  if (error) return bad(error);
  // Platform templates only: a store's own is not this screen's to change.
  if (body.id && !(await db(cfg).one('listing_templates', `id=eq.${body.id}&tenant_id=is.null&select=id`))) {
    return bad('No such template', 404);
  }

  let id;
  try {
    id = await db(cfg).rpc('save_listing_template', { p_template: { ...template, id: body.id ?? null } });
  } catch (err) {
    if (err instanceof SupabaseError && err.status === 409) return bad('Another template already has that name.', 409);
    throw err;
  }
  await audit(cfg, op.userId, body.id ? 'template.update' : 'template.create', {
    subject: template.name,
    detail: { id, active: template.active, fields: template.fields.map((f) => f.key) },
  });
  return json({ ok: true, id });
}

// ── JOBS ─────────────────────────────────────────────────────────────────────

const JOB = 'id,kind,tenant_id,payload,status,attempts,max_attempts,last_error,run_at,created_at,finished_at';

// What failed for good, and what is waiting to be tried again.
export async function listJobs(cfg) {
  const [failed, waiting] = await Promise.all([
    db(cfg).select('jobs', `status=eq.failed&select=${JOB}&order=created_at.desc&limit=100`),
    db(cfg).select('jobs', `status=in.(queued,running)&select=${JOB}&order=run_at.asc&limit=100`),
  ]);
  const ids = [...new Set([...failed, ...waiting].map((j) => j.tenant_id).filter(Boolean))];
  const names = ids.length ? await db(cfg).select('tenants', `id=in.(${ids.join(',')})&select=id,name`) : [];
  const named = (j) => ({ ...j, tenant_name: names.find((t) => t.id === j.tenant_id)?.name ?? null });
  return json({ failed: failed.map(named), waiting: waiting.map(named) });
}

export async function retryJob(request, cfg, op, jobId) {
  let rows;
  try {
    rows = await db(cfg).update('jobs', `id=eq.${jobId}&status=eq.failed`, {
      status: 'queued', attempts: 0, run_at: new Date().toISOString(), finished_at: null,
    });
  } catch (err) {
    if (err instanceof SupabaseError && err.status === 409) return bad('The same job is already waiting to run.', 409);
    throw err;
  }
  if (!rows.length) return bad('That job is no longer failed.', 409);
  await audit(cfg, op.userId, 'job.retry', { tenantId: rows[0].tenant_id, subject: rows[0].kind, detail: { id: jobId } });
  return json({ ok: true });
}
