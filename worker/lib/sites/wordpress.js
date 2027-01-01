import { escapeHtml } from '../http.js';
import { SiteError, basicAuth, callSite } from './http.js';

// A WordPress site without a shop: each listing is a post, or whatever kind of
// page the site's theme uses for its listings (a pet, a car, a property).
//
// Signed in with an application password, which the store approves on its own
// website and can take back there. The post is written whole each time, so a
// change made to it on the website is replaced by the next one made here.

async function wp(site, path, { query = {}, ...init } = {}) {
  const { username, password } = site.credentials ?? {};
  if (!username || !password) throw new SiteError('auth', 'Connect the website again');
  const url = new URL(`${site.url}/wp-json/wp/v2/${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return callSite(site.cfg, url.href, { ...init, headers: { Authorization: basicAuth(username, password), ...init.headers } });
}

const typeOf = (site) => (/^[a-z0-9_-]{1,60}$/i.test(site.settings?.type ?? '') ? site.settings.type : 'posts');
const naira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

function content(item, photos) {
  const rows = item.details.map((d) => `<li><strong>${escapeHtml(d.label)}:</strong> ${escapeHtml(d.value)}</li>`).join('');
  return [
    `<p><strong>${item.quantity > 0 ? naira(item.price) : 'Sold out'}</strong></p>`,
    item.html,
    rows ? `<ul>${rows}</ul>` : '',
    ...photos.slice(1).map((p) => `<figure class="wp-block-image"><img src="${escapeHtml(p.url)}" alt="${escapeHtml(item.title)}"></figure>`),
    item.quantity > 0 && item.link ? `<p><a href="${escapeHtml(item.link)}">Buy or ask about this</a></p>` : '',
  ].filter(Boolean).join('\n');
}

// The site's own copy of each photo, sent once.
async function photosOn(site, item, known = {}) {
  const out = [];
  for (const image of item.images) {
    let there = known[image.path];
    if (!there) {
      site.cfg.siteCalls = (site.cfg.siteCalls ?? 0) + 1;
      const res = await fetch(image.url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new SiteError('down', 'A photo could not be read');
      const { data } = await wp(site, 'media', {
        method: 'POST',
        raw: true,
        body: await res.arrayBuffer(),
        headers: {
          'Content-Type': res.headers.get('content-type') ?? 'image/jpeg',
          'Content-Disposition': `attachment; filename="${image.path.split('/').pop().replace(/[^\w.-]/g, '')}"`,
        },
      });
      there = { id: data.id, url: data.source_url };
    }
    out.push({ path: image.path, ...there });
  }
  return out;
}

async function write(site, pub, item) {
  const photos = await photosOn(site, item, pub.refs.images);
  const { price_field: field } = site.settings ?? {};
  const { data } = await wp(site, `${typeOf(site)}${pub.external_id ? `/${pub.external_id}` : ''}`, {
    method: 'POST',
    body: {
      title: item.title,
      content: content(item, photos),
      status: item.listed ? 'publish' : 'draft',
      featured_media: photos[0]?.id ?? 0,
      ...(pub.external_id ? {} : { slug: slugOf(item) }),
      ...(field?.key ? { meta: { [field.key]: field.type === 'string' ? String(item.price) : Number(item.price) } } : {}),
      ...(site.settings?.category && typeOf(site) === 'posts' && !pub.external_id ? { categories: [site.settings.category] } : {}),
    },
  });
  return {
    external_id: String(data.id),
    external_url: data.link ?? null,
    refs: { ...pub.refs, images: Object.fromEntries(photos.map((p) => [p.path, { id: p.id, url: p.url }])) },
  };
}

const slugOf = (item) =>
  `${item.title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50)}-${item.code.toLowerCase()}`.replace(/^-/, '');

export const wordpress = {
  label: 'WordPress',
  can: { receive: false, import: false },

  async check(site) {
    const { data } = await wp(site, 'users/me', { query: { context: 'edit' } });
    if (!data?.capabilities?.publish_posts || !data.capabilities.upload_files) {
      throw new SiteError('refused', "That WordPress account can't publish posts. Connect with an Editor or Administrator account.");
    }
  },

  async publish(site, item) {
    // One made by an earlier try that we never heard back from.
    const { data } = await wp(site, typeOf(site), { query: { slug: slugOf(item), status: 'publish,draft', context: 'edit' } });
    return write(site, { external_id: data?.[0]?.id ? String(data[0].id) : null, refs: {} }, item);
  },

  update: (site, pub, item) => write(site, pub, item),
  setAvailability: (site, pub, item) => write(site, pub, item),

  async remove(site, pub) {
    await wp(site, `${typeOf(site)}/${pub.external_id}`, { method: 'POST', body: { status: 'draft' } });
  },

  async read(site, pub) {
    try {
      const { data } = await wp(site, `${typeOf(site)}/${pub.external_id}`, { query: { context: 'edit', _fields: 'id,status' } });
      return data.status === 'trash' ? null : { listed: !['draft', 'private', 'pending'].includes(data.status) };
    } catch (err) {
      if (err.kind === 'gone') return null;
      throw err;
    }
  },

  // The kinds of page it has, and the fields of the chosen one that could hold
  // a price: only those the site lets other apps write.
  async options(site) {
    const [types, schema, cats] = await Promise.all([
      wp(site, 'types', { query: { context: 'edit' } }),
      wp(site, typeOf(site), { method: 'OPTIONS' }).catch(() => null),
      typeOf(site) === 'posts' ? wp(site, 'categories', { query: { per_page: 100 } }).catch(() => null) : null,
    ]);
    const meta = schema?.data?.schema?.properties?.meta?.properties ?? {};
    return {
      types: Object.values(types.data ?? {})
        .filter((t) => t.viewable && t.rest_base && !['attachment'].includes(t.slug))
        .map((t) => ({ id: t.rest_base, name: t.name })),
      price_fields: Object.entries(meta)
        .filter(([key, f]) => key !== 'footnotes' && ['string', 'number', 'integer'].includes(f?.type))
        .map(([key, f]) => ({ key, type: f.type })),
      categories: (cats?.data ?? []).map((c) => ({ id: c.id, name: c.name })),
    };
  },

  // Takes back the password it was given.
  async disconnect(site) {
    try {
      const { data } = await wp(site, 'users/me/application-passwords/introspect');
      await wp(site, `users/me/application-passwords/${data.uuid}`, { method: 'DELETE' });
      return null;
    } catch {
      return 'To finish, remove Vendwyze on your website: Users → Profile → Application Passwords.';
    }
  },
};
