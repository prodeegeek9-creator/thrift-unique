import { supabase } from './supabase.js';
import { allFeatures, hasFeature } from './features.js';
import { callWorker } from './api.js';

// The plan card, the usage counters and the feature list.

// Usage this month: "Listings 24 · Orders 9 · Social posts 68".
//
// Counted from the rows rather than kept as a running total on the tenant. A
// counter column drifts the first time anything is deleted or a webhook is
// replayed, and the only person who notices is a seller being told they are
// over a limit they have not reached.
export async function fetchUsage(tenantId) {
  const empty = { listings: 0, orders: 0, socialPosts: 0, since: null };
  if (!tenantId) return empty;

  const since = startOfMonth();

  const [listings, orders, posts] = await Promise.all([
    supabase
      .from('products')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId)
      .gte('created_at', since),
    supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId)
      .gte('created_at', since),
    supabase
      .from('listing_channel_posts')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenantId)
      .eq('status', 'posted')
      .gte('created_at', since),
  ]);

  for (const r of [listings, orders, posts]) if (r.error) throw r.error;

  return {
    listings: listings.count ?? 0,
    orders: orders.count ?? 0,
    socialPosts: posts.count ?? 0,
    since,
  };
}

// What this store has, by name.
export function planFeatures(tenant) {
  if (!tenant) return [];
  return allFeatures().filter((f) => hasFeature(tenant, f.key));
}

// WhatsApp Status is on every tier and so has no flag, but the Billing screen
// still lists it — it is the thing the whole product is built around, and a
// feature list that omits it reads as if Starter gets nothing.
export const ALWAYS_INCLUDED = ['WhatsApp bot', 'WhatsApp Status'];

function startOfMonth() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
}

// ── THE PLAN FEE ─────────────────────────────────────────────────────────────
//
// Charged by the Worker (worker/lib/billing.js), which holds the prices, the
// invoices and any saved card.

export const fetchBillingSummary = (tenantId) =>
  callWorker(`/api/billing?tenant=${encodeURIComponent(tenantId)}`, { method: 'GET' });

export const payPlanNow = (tenantId) => callWorker('/api/billing/pay-now', { body: { tenant: tenantId } });

export const setAutoRenew = (tenantId, on) => callWorker('/api/billing/auto-renew', { body: { tenant: tenantId, on } });

// What this store can use and what is left: { plan, addons, limits }.
export const fetchEntitlements = (tenantId) =>
  callWorker(`/api/entitlements?tenant=${encodeURIComponent(tenantId)}`, { method: 'GET' });

// The public pay page, /billing/pay/<ref>: no login, the reference is the key.
export async function fetchPlanInvoice(ref, reference) {
  const q = reference ? `?reference=${encodeURIComponent(reference)}` : '';
  const res = await fetch(`/api/billing/pay/${ref}${q}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

export async function startPlanPayment(ref, autoRenew) {
  const res = await fetch(`/api/billing/pay/${ref}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auto_renew: autoRenew }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

// Changing plan (owner only). Answers { done: 'changed' | 'pay' | 'scheduled'
// | 'kept', pay_url?, amount?, effective_at? }. See worker/lib/planChange.js.
export const changePlan = (tenantId, tier) => callWorker('/api/billing/change-plan', { body: { tenant: tenantId, tier } });

// The dashboard's upgrade card: { nudge } or { nudge: null }.
export const fetchNudge = (tenantId) =>
  callWorker(`/api/billing/nudge?tenant=${encodeURIComponent(tenantId)}`, { method: 'GET' });

// A screen the plan doesn't include was opened. Fire and forget.
export const recordLocked = (tenantId, flag) =>
  callWorker('/api/billing/locked', { body: { tenant: tenantId, flag } }).catch(() => null);
