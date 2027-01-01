import { SiteError, basicAuth, callSite } from './http.js';

// A WooCommerce shop, over its REST API (wc/v3).
//
// The store presses Approve on its own website, which sends us a key
// (routes/websites.js). Products are found again by SKU, which is the
// listing's Vendwyze code, so one that was made but whose answer never reached
// us is not made twice.

const money = (n) => String(Math.round(Number(n) * 100) / 100);

async function wc(site, path, { method = 'GET', body, query = {} } = {}) {
  const { consumer_key: key, consumer_secret: secret } = site.credentials ?? {};
  if (!key || !secret) throw new SiteError('auth', 'Connect the website again');
  const url = new URL(`${site.url}/wp-json/wc/v3/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers = {};
  // Some hosts strip the Authorization header before WordPress sees it, and
  // WooCommerce takes the key this way for them.
  if (site.refs.key_in_url) {
    url.searchParams.set('consumer_key', key);
    url.searchParams.set('consumer_secret', secret);
  } else {
    headers.Authorization = basicAuth(key, secret);
  }
  return callSite(site.cfg, url.href, { method, headers, body });
}

// As we compare it: what sync.js calls a snapshot, as far as WooCommerce has one.
function seen(p) {
  const counted = p.manage_stock === true && p.stock_quantity != null;
  return {
    price: Number(p.price || p.regular_price || 0),
    // null: the website doesn't count this one.
    quantity: counted ? Math.max(0, Math.trunc(Number(p.stock_quantity))) : null,
    in_stock: p.stock_status !== 'outofstock',
    listed: p.status === 'publish',
  };
}

const imageIds = (images, answer) =>
  Array.isArray(answer) && answer.length === images.length ? Object.fromEntries(images.map((i, n) => [i.path, answer[n].id])) : {};

function stockFields(item, refs) {
  return refs.uncounted
    ? { stock_status: item.quantity > 0 ? 'instock' : 'outofstock' }
    : { manage_stock: true, stock_quantity: item.quantity };
}

function fieldsOf(item, changed, refs, settings) {
  const has = (k) => changed.includes(k);
  return {
    ...(has('title') ? { name: item.title } : {}),
    ...(has('description') ? { description: item.html } : {}),
    // An empty sale price, or the website would go on showing the old one.
    ...(has('price') ? { regular_price: money(item.price), sale_price: '' } : {}),
    ...(has('quantity') ? stockFields(item, refs) : {}),
    ...(has('listed') ? { status: item.listed ? 'publish' : 'draft' } : {}),
    ...(has('images')
      ? { images: item.images.map((i) => (refs.images?.[i.path] ? { id: refs.images[i.path] } : { src: i.url, alt: item.title })) }
      : {}),
    ...(has('details')
      ? { attributes: item.details.map((d, position) => ({ name: d.label, options: [d.value], visible: true, variation: false, position })) }
      : {}),
    ...(settings?.category ? { categories: [{ id: settings.category }] } : {}),
  };
}

const result = (p, item, refs, changed) => ({
  external_id: String(p.id),
  external_url: p.permalink ?? null,
  refs: changed.includes('images') ? { ...refs, images: imageIds(item.images, p.images) } : refs,
});

const ALL = ['title', 'description', 'price', 'quantity', 'listed', 'images', 'details'];
const HOOKS = ['product.updated', 'product.deleted'];

export const woocommerce = {
  label: 'WooCommerce',
  // What it can't do is said on the website's card.
  can: { receive: true, import: true },

  async check(site) {
    const probe = () => wc(site, 'settings/general/woocommerce_currency');
    let answer;
    try {
      answer = await probe();
    } catch (err) {
      if (err.kind !== 'auth' || site.refs.key_in_url) throw err;
      site.refs.key_in_url = true;
      try {
        answer = await probe();
      } catch (again) {
        delete site.refs.key_in_url;
        throw again;
      }
    }
    // Our prices are naira, and WooCommerce would show the number in its own currency.
    const currency = answer.data?.value;
    if (currency && currency !== 'NGN') {
      throw new SiteError('refused', `That shop's prices are in ${currency}. Vendwyze prices are in naira, so set its currency to Nigerian naira first.`);
    }
  },

  async publish(site, item) {
    const body = { type: 'simple', sku: item.code, ...fieldsOf(item, ALL, {}, site.settings) };
    try {
      const { data } = await wc(site, 'products', { method: 'POST', body });
      return result(data, item, {}, ALL);
    } catch (err) {
      if (!/\bsku\b/i.test(`${err.code ?? ''} ${err.message}`.replace(/_/g, ' '))) throw err;
      // Already there: an earlier try that we never heard back from.
      // Or in its bin, which still holds the code: it is taken out again.
      const there = (await this.find(site, item.code)) ?? (await this.find(site, item.code, 'trash'));
      if (!there) throw new SiteError('refused', `Another product on the website already uses the code ${item.code}`);
      return this.update(site, { external_id: String(there.id), refs: {} }, item, ALL);
    }
  },

  async find(site, code, status = 'any') {
    const { data } = await wc(site, 'products', { query: { sku: code, status } });
    return data?.[0] ?? null;
  },

  async update(site, pub, item, changed) {
    const body = fieldsOf(item, changed, pub.refs, null);
    const { data } = await wc(site, `products/${pub.external_id}`, { method: 'PUT', body });
    return result(data, item, pub.refs, changed);
  },

  setAvailability(site, pub, item, changed) {
    return this.update(site, pub, item, changed);
  },

  // Hidden, not deleted: its reviews and orders are the store's.
  async remove(site, pub) {
    await wc(site, `products/${pub.external_id}`, { method: 'PUT', body: { status: 'draft' } });
  },

  // null: deleted there.
  async read(site, pub) {
    try {
      const { data } = await wc(site, `products/${pub.external_id}`);
      return data.status === 'trash' ? null : seen(data);
    } catch (err) {
      if (err.kind === 'gone') return null;
      throw err;
    }
  },

  async options(site) {
    const { data } = await wc(site, 'products/categories', { query: { per_page: 100, orderby: 'name' } });
    return { categories: (data ?? []).map((c) => ({ id: c.id, name: unescape(c.name) })) };
  },

  // Has the shop tell us when a product changes. True if it wasn't already.
  async listen(site, deliveryUrl, secret) {
    const { data } = await wc(site, 'webhooks', { query: { per_page: 100 } });
    let fresh = false;
    for (const topic of HOOKS) {
      const mine = (data ?? []).find((h) => h.topic === topic && h.delivery_url === deliveryUrl);
      if (mine?.status === 'active' && site.refs.hooks?.includes(mine.id)) continue;
      fresh = true;
      const body = { name: 'Vendwyze', topic, delivery_url: deliveryUrl, secret, status: 'active' };
      const made = await wc(site, mine ? `webhooks/${mine.id}` : 'webhooks', { method: mine ? 'PUT' : 'POST', body });
      site.refs.hooks = [...new Set([...(site.refs.hooks ?? []), made.data.id])];
    }
    return fresh;
  },

  async disconnect(site) {
    for (const id of site.refs.hooks ?? []) {
      await wc(site, `webhooks/${id}`, { method: 'DELETE', query: { force: 'true' } }).catch(() => {});
    }
    return 'To finish, delete the Vendwyze key on your website: WooCommerce → Settings → Advanced → REST API.';
  },

  // One page of what the shop sells, oldest first.
  async list(site, { page, size }) {
    const { data, headers } = await wc(site, 'products', {
      query: { type: 'simple', status: 'publish', per_page: size, page, orderby: 'id', order: 'asc' },
    });
    return {
      total: Number(headers.get('x-wp-total') ?? 0),
      products: (data ?? []).map((p) => ({
        external_id: String(p.id),
        external_url: p.permalink ?? null,
        sku: p.sku || null,
        title: unescape(p.name).slice(0, 120).trim(),
        description: plain(p.description || p.short_description).slice(0, 2000),
        images: (p.images ?? []).slice(0, 4).map((i) => ({ id: i.id, url: i.src })),
        ...seen(p),
      })),
    };
  },

  async countOthers(site) {
    const { headers } = await wc(site, 'products', { query: { type: 'variable', status: 'publish', per_page: 1 } });
    return Number(headers.get('x-wp-total') ?? 0);
  },
};

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', hellip: '…' };
export const unescape = (s) =>
  String(s ?? '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
const plain = (html) =>
  unescape(String(html ?? '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
