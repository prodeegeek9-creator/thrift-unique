import { useEffect } from 'react';
import { useAuth } from './AuthContext.jsx';
import { useTenant } from './TenantContext.jsx';
import { callWorker } from './api.js';
import { filterQuery } from '../../shared/catalogue.js';

// A store's public pages: what they read, where they link, and the count of
// who came (worker/routes/storefront.js).

// On a store's own domain the Worker says whose it is, and "/" is the store.
export const hostedStore = document.querySelector('meta[name="vendwyze-store"]')?.content || null;
export const storePath = (slug) => (hostedStore === slug ? '/' : `/s/${slug}`);

// The first items arrive inside the page, which is one trip fewer on a slow
// phone. Good for that one look: later visits ask again.
let inline;
try {
  inline = JSON.parse(document.getElementById('store-data')?.textContent ?? 'null');
} catch {
  inline = null;
}
export function takeInline(slug, query) {
  const hit = inline?.slug === slug && inline.query === query ? inline : null;
  inline = null;
  return hit;
}

// → { store, items }, or null for a store that isn't there.
export async function fetchStorefront(slug, filters = {}, { offset = 0, limit, signal } = {}) {
  const params = new URLSearchParams(filterQuery(filters));
  if (offset) params.set('offset', offset);
  if (limit) params.set('limit', limit);
  const res = await fetch(`/api/storefront/${encodeURIComponent(slug)}?${params}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

// A beacon, so a tap that leaves for WhatsApp is still counted.
export function countView(slug, kind, code = null) {
  const body = JSON.stringify({
    kind, code, ref: document.referrer || null, utm: new URLSearchParams(window.location.search).get('utm_source'),
  });
  const url = `/api/storefront/${encodeURIComponent(slug)}/view`;
  try {
    if (!navigator.sendBeacon?.(url, body)) fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
  } catch { /* not counted */ }
}

// Counts the page once it is showing, unless the person looking works at the
// store. → the same for a WhatsApp tap on it.
export function useViewCount(slug, kind, code = null) {
  const { memberships, loading } = useTenant();
  const { loading: authLoading } = useAuth();
  const waiting = loading || authLoading;
  const mine = memberships.some((m) => m.slug === slug);
  useEffect(() => {
    if (slug && !waiting && !mine) countView(slug, kind, code);
  }, [slug, kind, code, waiting, mine]);
  return () => {
    if (slug && !mine) countView(slug, 'whatsapp', code);
  };
}

// ── The dashboard's Store page screen ────────────────────────────────────────

export const fetchStoreSettings = (tenantId) =>
  callWorker(`/api/store-settings?tenant=${encodeURIComponent(tenantId)}`, { method: 'GET' });
export const saveStoreSettings = (tenantId, { store, delivery }) =>
  callWorker('/api/store-settings/save', { body: { tenant: tenantId, store, delivery } });
export const setStoreDomain = (tenantId, hostname) =>
  callWorker('/api/store-settings/domain', { body: { tenant: tenantId, hostname } });
export const checkStoreDomain = (tenantId) => callWorker('/api/store-settings/domain/check', { body: { tenant: tenantId } });
export const removeStoreDomain = (tenantId) => callWorker('/api/store-settings/domain/remove', { body: { tenant: tenantId } });
