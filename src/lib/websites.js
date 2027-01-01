import { callWorker } from './api.js';

// A store's own websites (worker/routes/websites.js, migration 0062).

const read = (path, tenantId, more = {}) => callWorker(`/api/websites${path}?${new URLSearchParams({ tenant: tenantId, ...more })}`, { method: 'GET' });
const send = (path, tenantId, body) => callWorker(`/api/websites${path}`, { body: { tenant: tenantId, ...body } });

export const fetchWebsites = (tenantId) => read('', tenantId).then((r) => r.websites);
export const fetchWebsiteListings = (tenantId, id) => read('/listings', tenantId, { id }).then((r) => r.listings);
export const fetchWebsiteOptions = (tenantId, id) => read('/options', tenantId, { id });

export const startWebsite = (tenantId, body) => send('/start', tenantId, body);
export const finishWebsite = (tenantId, body) => send('/finish', tenantId, body);
export const saveWebsite = (tenantId, body) => send('/settings', tenantId, body);
export const publishListings = (tenantId, body) => send('/publish', tenantId, body);
export const importProducts = (tenantId, body) => send('/import', tenantId, body);
export const checkWebsite = (tenantId, id) => send('/check', tenantId, { id });
export const disconnectWebsite = (tenantId, id) => send('/disconnect', tenantId, { id });

export const KINDS = [
  { id: 'woocommerce', name: 'WooCommerce shop', about: 'Your WordPress site has a shop with a cart.' },
  { id: 'wordpress', name: 'WordPress site', about: 'No shop on it. Each item becomes a page or post.' },
  { id: 'custom', name: 'Something else', about: 'Built by a developer, or run with n8n, Zapier or Make.' },
];

// The store is back from approving on its website. What the address holds is
// read once and wiped from it: a WordPress approval carries the password.
export function takeReturn() {
  const q = new URLSearchParams(window.location.search);
  const id = q.get('connect');
  if (!id) return null;
  window.history.replaceState(window.history.state, '', window.location.pathname);
  return {
    id,
    refused: ['0', 'false'].includes(q.get('success')),
    kind: q.has('password') || q.has('user_login') || q.get('success') === 'false' ? 'wordpress' : 'woocommerce',
    ...(q.get('password') ? { username: q.get('user_login'), password: q.get('password') } : {}),
  };
}
