import { require_ } from '../lib/env.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { loadPlans } from '../lib/plans.js';
import { entitlements } from '../lib/limits.js';

// GET /api/plans: what is for sale, for the homepage and the dashboard. Public:
// it is the price list. Plans still being prepared are left out.
export async function publicPlans(env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const catalog = await loadPlans(cfg);
  return json(
    {
      plans: catalog.plans.filter((p) => p.on_sale),
      features: catalog.features,
    },
    200,
    { 'cache-control': 'public, max-age=60' }
  );
}

// GET /api/entitlements?tenant=…: what this store can use, and what is left.
// Anybody on the team; what each add-on costs is for those who see billing.
export async function storeEntitlements(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const tenantId = new URL(request.url).searchParams.get('tenant');
  let member;
  try {
    member = await requireMember(request, cfg, tenantId);
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  const found = await entitlements(cfg, tenantId);
  if (!found) return json({ error: 'No such store' }, 404);
  if (member.role === 'staff') found.addons = found.addons.map(({ price, ...a }) => a);
  return json(found);
}
