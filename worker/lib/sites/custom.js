import { callSite } from './http.js';

// Any other website, or an automation (n8n, Zapier, Make): each change is a
// signed POST to one address. public/website-guide.txt is the contract a
// developer builds against, so a change here is a change there.

const enc = new TextEncoder();

export async function signature(secret, timestamp, body) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function post(site, event, listing = null, changed = null) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ event, ...(listing ? { listing } : {}), ...(changed ? { changed } : {}) });
  const { data } = await callSite(site.cfg, site.url, {
    method: 'POST',
    raw: true,
    body,
    timeout: 20_000,
    headers: {
      'Content-Type': 'application/json',
      'X-Vendwyze-Timestamp': timestamp,
      'X-Vendwyze-Signature': await signature(site.credentials?.secret ?? '', timestamp, body),
    },
  });
  return data;
}

const shape = (item, pub) => ({
  code: item.code,
  id: pub?.external_id ?? null,
  title: item.title,
  description: item.description,
  price: item.price,
  currency: 'NGN',
  quantity: item.quantity,
  available: item.listed && item.quantity > 0,
  details: item.details,
  photos: item.images.map((i) => i.url),
  url: item.link,
});

// Its own id and link for the listing, if it says; else ours will do.
function answer(data, item, pub) {
  const id = ['string', 'number'].includes(typeof data?.id) && String(data.id).length <= 200 ? String(data.id) : null;
  return {
    external_id: id ?? pub?.external_id ?? item.code,
    external_url: typeof data?.url === 'string' && /^https:\/\/\S{1,500}$/.test(data.url) ? data.url : pub?.external_url ?? null,
    refs: pub?.refs ?? {},
  };
}

export const custom = {
  label: 'Your own website',
  can: { receive: false, import: false },
  check: async (site) => void (await post(site, 'ping')),
  publish: async (site, item) => answer(await post(site, 'listing.published', shape(item)), item),
  update: async (site, pub, item, changed) => answer(await post(site, 'listing.updated', shape(item, pub), changed), item, pub),
  setAvailability: async (site, pub, item, changed) => answer(await post(site, 'listing.availability', shape(item, pub), changed), item, pub),
  remove: async (site, pub, item) => void (await post(site, 'listing.removed', { code: item.code, id: pub.external_id })),
  disconnect: async () => null,
};
