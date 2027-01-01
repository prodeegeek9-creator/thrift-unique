// What each plan is called, costs and unlocks, and whether this store has a
// feature.
//
// The plans are rows, edited in the admin console (migration 0056), and read
// from the Worker once per visit: loadCatalog(), which TenantContext waits for.
// Until then, or if that fails, shared/planCatalog.js stands in.
//
// Four things come from here: whether a nav item renders locked (navItems.js),
// the badge it carries (TierBadge.jsx), whether a route shows its page or an
// upsell (RequireFeature.jsx), and the plan names. All of it is presentation:
// what a store can really do is decided by its tenant_features rows, which the
// Worker and the database read for themselves.
import { DEFAULT_CATALOG, planById, planForFeature as forFeature } from '../../shared/planCatalog.js';

let catalog = DEFAULT_CATALOG;
let loading = null;

// The price list: { plans, features }. Throws if it can't be read, for a page
// that must not show an old price.
export async function fetchPriceList() {
  const res = await fetch('/api/plans', { signal: AbortSignal.timeout?.(8000) });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  const next = await res.json();
  if (!next?.plans?.length) throw new Error('No plans');
  return next;
}

export function loadCatalog() {
  loading ??= fetchPriceList()
    .then((next) => {
      catalog = { ...catalog, ...next };
    })
    .catch((err) => {
      loading = null;
      console.warn('plans not read:', err?.message ?? err);
    });
  return loading;
}

const capital = (id) => (id ? id[0].toUpperCase() + id.slice(1) : '');

// A plan that is no longer sold isn't in the price list; TenantContext gives
// the store's own plan its name.
export const planName = (id) => planById(catalog, id)?.name ?? planById(DEFAULT_CATALOG, id)?.name ?? capital(id);
export const knowsPlan = (id) => Boolean(planById(catalog, id));
export const planForFeature = (flag) => forFeature(catalog, flag);
export const featureName = (flag) => catalog.features.find((f) => f.key === flag)?.name ?? flag;
export const allFeatures = () => catalog.features;

// "Growth+" when bigger plans have it too, "Business" when only the biggest
// does. Null when everybody has it.
export function badgeFor(flag) {
  const plan = flag ? planForFeature(flag) : null;
  if (!plan) return null;
  const top = catalog.plans.at(-1)?.id === plan.id;
  return { label: top ? plan.name : `${plan.name}+`, top };
}

// Whether a tenant has a flag. Every store has a row for every feature
// (migration 0056); the plan is only asked if one is missing. Something that
// isn't a feature of any plan is everybody's.
export function hasFeature(tenant, flag) {
  if (!tenant) return false;
  const row = tenant.features?.[flag];
  if (row !== undefined) return row;
  if (!catalog.features.some((f) => f.key === flag)) return true;
  return Boolean(planById(catalog, tenant.tier)?.features.includes(flag));
}

// The channels a tenant can publish to, in the order the mockups show them.
export const CHANNELS = [
  { id: 'whatsapp', label: 'WhatsApp', flag: null },
  { id: 'instagram', label: 'Instagram', flag: 'publish_instagram' },
  { id: 'facebook', label: 'Facebook', flag: 'publish_facebook' },
  { id: 'tiktok', label: 'TikTok', flag: 'publish_tiktok' },
];
