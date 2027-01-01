import { db } from './supabase.js';
import { DEFAULT_CATALOG, isCatalog, planById, planForFeature as forFeature } from '../../shared/planCatalog.js';

// The plans: prices, commission, features and limits.
//
// They are rows, edited in the admin console (migration 0056), read here once
// every CATALOG_TTL and kept for the whole isolate. They are the same for
// every store, so nothing about one request leaks into another. loadPlans()
// runs at the start of every request and cron (worker/index.js); everything
// else asks the functions below, which never wait.
//
// Whether one store has a feature is not answered here: that is its
// tenant_features row, which the database works out from its plan, its add-ons
// and anything an admin set for it.

export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 7;

// How long a buyer has to confirm receipt before an escrow hold releases on
// its own (lib/orders.js). Here rather than there so the bot's plan list and
// terms can quote it without importing the order code.
export const CONFIRM_WINDOW_DAYS = 7;

const CATALOG_TTL = 30_000;

let catalog = DEFAULT_CATALOG;
let readAt = 0;

export async function loadPlans(cfg, { fresh = false, now = Date.now() } = {}) {
  if (!fresh && now - readAt < CATALOG_TTL) return catalog;
  readAt = now;
  try {
    const next = await db(cfg).rpc('plan_catalog', {});
    if (isCatalog(next)) catalog = next;
  } catch (err) {
    // The last ones read still stand.
    console.error('plans not read:', err?.message ?? err);
  }
  return catalog;
}

// For tests.
export function usePlans(next = DEFAULT_CATALOG) {
  catalog = next;
  readAt = Date.now();
}

export const plans = () => catalog;
export const planOf = (id) => planById(catalog, id);
export const planName = (id) => planOf(id)?.name ?? (id ? id[0].toUpperCase() + id.slice(1) : id);
export const plansOnSale = () => catalog.plans.filter((p) => p.on_sale);
export const isOnSale = (id) => Boolean(planOf(id)?.on_sale);
export const planIncludes = (id, flag) => Boolean(planOf(id)?.features.includes(flag));
export const planForFeature = (flag) => forFeature(catalog, flag);
export const commissionOf = (id) => Number(planOf(id)?.commission_pct ?? DEFAULT_CATALOG.plans[1].commission_pct);

// Where a plan stands among the others: higher is bigger. -1 when unknown.
export const tierRank = (id) => planOf(id)?.rank ?? -1;

// A plan's monthly price. A store can't be on a plan without one unless it has
// a price of its own, so reaching the throw means somebody would otherwise
// have been charged a guess.
export function planPrice(id) {
  const price = planOf(id)?.price;
  if (price == null) throw new Error(`no price for plan ${id}`);
  return Number(price);
}

// What a store pays a month on a plan: its agreed price if it has one, else
// the plan's, plus its add-ons. An agreed price of zero means it pays nothing
// at all, and is never invoiced.
export function feeOn(tenant, id) {
  const agreed = tenant?.plan_price;
  if (agreed != null && Number(agreed) === 0) return 0;
  return (agreed != null ? Number(agreed) : planPrice(id)) + Number(tenant?.addons_fee ?? 0);
}
