import { config } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { escapeHtml, json, summarise } from '../lib/http.js';
import { publicUrl } from '../lib/media.js';
import { domainsReady, storeAt } from '../lib/domains.js';
import { filterQuery, readFilters, PAGE_SIZE } from '../../shared/catalogue.js';

// The app's document, to add link-preview tags to.
//
// Asked for as "/", fresh: not "/index.html", which Cloudflare's asset layer
// answers with a redirect to "/" and no body, and not with the browser's own
// headers, whose If-None-Match can get a 304 with no body. Either one, wrapped
// in a 200, is a blank page. null when the document isn't what we expect, and
// the caller then serves the request exactly as the asset layer would.
async function appShell(request, env) {
  const res = await env.ASSETS.fetch(new Request(new URL('/', request.url), { method: 'GET' }));
  if (res.status !== 200) return null;
  const html = await res.text();
  return html.includes('id="root"') && html.includes('</head>') ? html : null;
}

// Whatever the asset layer would have served for this request unchanged.
function plain(request, env) {
  return env.ASSETS.fetch(request);
}

// GET /p/:code — the shared product link, rendered at the edge.
//
// The page itself is the same React bundle everyone else gets. What has to
// happen here is the link preview: a scraper does not run JavaScript, so
// without this a listing forwarded on WhatsApp or posted to Facebook arrives
// as a bare URL instead of a photo and a price. That difference is most of
// whether anyone taps it.
//
// Every failure path ends in "serve the page we would have served anyway".
// These tags are an enhancement; the listing still has to render if Supabase
// is slow or the code is wrong.
//
// `hosted` is the store whose own domain this arrived on, if it did: another
// store's item isn't shown there, and the page is told whose domain it is.
export async function renderProductPage(request, env, code, hosted = null) {
  const product = await lookup(env, code).catch(() => null);
  if (hosted && product && product.tenant_slug !== hosted.slug) return toPlatform(request, env);
  if (!product && !hosted) return plain(request, env);

  const html = await appShell(request, env);
  if (!html) return plain(request, env);
  // Sold or gone: the page says so, and still links back to this store.
  if (!product) return page(html, [hostedTag(hosted)], { index: false });
  const origin = await homeOf(request, env, product.tenant_slug, hosted);

  const title = `${product.title} — ${product.tenant_name}`;
  const description = summarise(
    product.description || [formatNaira(product.price), condition(product.condition)].filter(Boolean).join(' · ')
  );

  // A storage path, not a URL — see the note on products.images in the catalog
  // migration. Resolving it against this origin, which is what happened
  // before anything ever wrote an image, produces a 404 that a scraper
  // silently drops and nobody sees.
  const image = publicUrl(config(env), product.images?.[0]);

  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta property="og:type" content="product">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(`${origin}/p/${product.public_code}`)}">`,
    `<meta property="og:site_name" content="${escapeHtml(product.tenant_name)}">`,
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    // A price in the card is the single most useful thing a scraper can show.
    `<meta property="product:price:amount" content="${escapeHtml(String(product.price))}">`,
    `<meta property="product:price:currency" content="NGN">`,
    `<link rel="canonical" href="${escapeHtml(`${origin}/p/${product.public_code}`)}">`,
    // The same facts for a search engine, which can then show the price and
    // that it is in stock under the link.
    data('ld+json', {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.title,
      description,
      sku: product.public_code,
      ...(image ? { image: (product.images ?? []).map((i) => publicUrl(config(env), i)).filter(Boolean) } : {}),
      offers: {
        '@type': 'Offer',
        price: Number(product.price),
        priceCurrency: 'NGN',
        availability: 'https://schema.org/InStock',
        url: `${origin}/p/${product.public_code}`,
        seller: { '@type': 'Organization', name: product.tenant_name },
      },
    }),
    ...(hosted ? [hostedTag(hosted)] : []),
  ];

  if (image) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(image)}">`,
      `<meta name="twitter:image" content="${escapeHtml(image)}">`,
      `<meta property="og:image:alt" content="${escapeHtml(product.title)}">`
    );
  }

  // Short, because a listing sells and the card should stop showing it soon
  // after. Long enough that a link going round a group chat is not one
  // database read per tap.
  return page(html, tags);
}

// The document with a page's own tags in it. It ships `noindex` by default to
// keep the dashboard out of search; a shared link is the one thing that wants
// the opposite, so the default is replaced rather than added to.
function page(html, tags, { index = true, cache = 'public, max-age=60, s-maxage=300' } = {}) {
  let body = html;
  if (index) {
    body = body
      .replace(/<meta\s+name="robots"[^>]*>/i, '<meta name="robots" content="index, follow">')
      .replace(/<title>[^<]*<\/title>/i, '')
      .replace(/<meta\s+name="description"[^>]*>/i, '');
  }
  // A function, so a "$&" in a store's own words is only ever text.
  body = body.replace('</head>', () => `${tags.join('\n    ')}\n  </head>`);
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': cache },
  });
}

// JSON inside a script tag. "<" is the one character that could end it early.
function data(type, value, id = null) {
  return `<script type="application/${type}"${id ? ` id="${id}"` : ''}>${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;
}

// ── A store's own domain ─────────────────────────────────────────────────────

// Tells the page which store's domain it is on (src/lib/storefront.js).
const hostedTag = (hosted) => `<meta name="vendwyze-store" content="${escapeHtml(hosted.slug)}">`;

const toPlatform = (request, env, path = null, status = 302) => {
  const url = new URL(request.url);
  return new Response(null, { status, headers: { location: `${config(env).publicOrigin ?? ''}${path ?? url.pathname}${url.search}` } });
};

// Where a store lives: its own domain once that works, whichever address the
// page was opened on, so search engines and shared cards agree on one.
async function homeOf(request, env, slug, hosted) {
  const here = new URL(request.url).origin;
  const cfg = config(env);
  if (hosted || !domainsReady(cfg)) return here;
  const domain = await db(cfg).rpc('store_domain', { store_slug: slug }).catch(() => null);
  return typeof domain === 'string' && domain ? `https://${domain}` : here;
}

// What a buyer needs there. The dashboard, webhooks and console are only on
// Vendwyze's own address.
const PUBLIC_API = /^\/api\/(storefront|checkout|whatsapp-number|plans)(\/|$)/;

// A request on a store's own domain, or null for everybody else's. `api` is
// the Worker's ordinary API handler.
export async function serveStoreDomain(request, env, api) {
  const url = new URL(request.url);
  const store = await storeAt(config(env), url.hostname);
  if (!store) return null;

  if (url.pathname.startsWith('/api/')) {
    return PUBLIC_API.test(url.pathname) ? api() : json({ error: 'Not found' }, 404);
  }
  const code = /^\/p\/([A-Za-z0-9]{4,10})\/?$/.exec(url.pathname)?.[1];
  const slug = /^\/s\/([a-z0-9-]{3,40})\/?$/i.exec(url.pathname)?.[1]?.toLowerCase();
  // The store no longer has the extra: its page is still where it always was.
  if (!store.on) return toPlatform(request, env, code ? null : `/s/${store.slug}`);
  if (url.pathname === '/') return renderStorePage(request, env, store.slug, store);
  if (code) return renderProductPage(request, env, code, store);
  if (slug === store.slug) return Response.redirect(`${url.origin}/${url.search}`, 302);
  return toPlatform(request, env);
}

// GET / — the platform's homepage, the one page besides product and store
// pages that should be found by search and preview well when shared. The
// document ships noindex for the dashboard's sake; here it is flipped.
export async function renderHomePage(request, env) {
  const html = await appShell(request, env);
  if (!html) return plain(request, env);
  const origin = new URL(request.url).origin;

  const title = 'Vendwyze: run your thrift store or brand from WhatsApp';
  const description =
    'List items from WhatsApp, auto-post to your Status, get your own store page and protected payments. For thrift stores and brands.';

  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(`${origin}/`)}">`,
    `<meta property="og:site_name" content="Vendwyze">`,
    `<meta name="twitter:card" content="summary">`,
  ];

  return page(html, tags, { cache: 'public, max-age=300' });
}

// GET /s/:slug — a store's own page, rendered at the edge for the same
// reason: the link a store shares in its bio or a group chat should arrive as
// its name and a photo, not a bare URL.
//
// Its first items come inside the page. On a slow phone that is one trip
// fewer before anything can be seen.
export async function renderStorePage(request, env, slug, hosted = null) {
  const url = new URL(request.url);
  const filters = readFilters(url.searchParams);
  const found = await readStore(env, slug, filters).catch((err) => {
    console.error('store page:', err?.message ?? err);
    return null;
  });
  const html = await appShell(request, env);
  if (!html) return plain(request, env);

  const ours = hosted ? [hostedTag(hosted)] : [];
  if (!found) return hosted ? page(html, ours, { index: false }) : plain(request, env);
  const { store, items } = found;
  const inline = data('json', { slug: store.slug, query: filterQuery(filters), store, items }, 'store-data');
  // A paused store has its name and nothing to preview.
  if (store.paused) return page(html, [...ours, inline], { index: false });

  const cfg = config(env);
  const origin = await homeOf(request, env, store.slug, hosted);
  const address = origin === url.origin && !hosted ? `${origin}/s/${store.slug}` : `${origin}/`;
  const title = store.seo_title || store.name;
  const count = items.all;
  const description =
    store.seo_description ||
    (store.about ? summarise(store.about) : null) ||
    (count
      ? `${count} item${count === 1 ? '' : 's'} for sale. Order on WhatsApp, payment protected by Vendwyze.`
      : 'Order on WhatsApp, payment protected by Vendwyze.');
  const image = [store.cover_url, store.logo_url, items.items[0]?.image].map((i) => publicUrl(cfg, i)).find(Boolean) ?? null;

  const tags = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(address)}">`,
    `<meta property="og:site_name" content="${escapeHtml(store.name)}">`,
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    // One address for search, however it was filtered.
    `<link rel="canonical" href="${escapeHtml(address)}">`,
    ...ours,
    inline,
  ];
  if (image) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(image)}">`,
      `<meta name="twitter:image" content="${escapeHtml(image)}">`
    );
  }
  return page(html, tags);
}

// ── What the pages ask for ───────────────────────────────────────────────────
//
//   GET  /api/storefront/:slug?<filters>&offset=   { store, items }
//   POST /api/storefront/:slug/view                { kind, code?, ref?, utm? }
//
// No sign-in: everything in the first is on the page for anybody to read.

export async function handleStorefront(request, env, path) {
  const m = /^\/api\/storefront\/([a-z0-9-]{3,40})(\/view)?$/i.exec(path);
  if (!m) return json({ error: 'Not found' }, 404);
  const slug = m[1].toLowerCase();
  if (m[2]) return request.method === 'POST' ? countView(request, env, slug) : json({ error: 'Method not allowed' }, 405);
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

  const params = new URL(request.url).searchParams;
  const whole = (name, max, otherwise) => {
    const n = Number(params.get(name) ?? NaN);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : otherwise;
  };
  const found = await readStore(env, slug, readFilters(params), {
    offset: whole('offset', 100_000, 0),
    limit: whole('limit', 48, PAGE_SIZE),
  });
  if (!found) return json({ error: 'No such store' }, 404);
  return json(found, 200, { 'cache-control': 'public, max-age=30' });
}

// The store and one page of its items, or null for a store that isn't open.
async function readStore(env, slug, filters, { offset = 0, limit = PAGE_SIZE } = {}) {
  const cfg = config(env);
  if (!cfg.supabaseUrl || !cfg.serviceKey) return null;
  const [store, items] = await Promise.all([
    db(cfg).rpc('public_storefront', { store_slug: slug }),
    db(cfg).rpc('public_catalogue', { store_slug: slug, p: { ...filters, offset, limit } }),
  ]);
  return store?.name ? { store, items } : null;
}

// ── Counting visits ──────────────────────────────────────────────────────────

const ROBOT = /bot|crawl|spider|slurp|headless|lighthouse|preview/i;
const SOURCES = [
  ['instagram', /instagram/i, /(^|\.)instagram\.com$/],
  ['tiktok', /tiktok|musical_ly|bytedancewebview/i, /(^|\.)tiktok\.com$/],
  ['facebook', /FBAN|FBAV|facebook/i, /(^|\.)(facebook\.com|fb\.com|messenger\.com)$/],
  ['whatsapp', /whatsapp/i, /(^|\.)(whatsapp\.com|wa\.me)$/],
  ['google', null, /(^|\.)google\.[a-z.]+$/],
];

// Instagram's and Facebook's own browsers often send no referrer, but say what
// they are. A utm_source on the link wins: somebody put it there to be counted.
export function sourceOf({ utm, ref, agent, host }) {
  const named = SOURCES.find(([name]) => String(utm ?? '').toLowerCase().includes(name));
  if (named) return named[0];
  let from = null;
  try {
    from = ref ? new URL(ref).hostname.toLowerCase() : null;
  } catch { /* not an address */ }
  const known = SOURCES.find(([, app, site]) => (from && site.test(from)) || (app && app.test(agent ?? '')));
  if (known) return known[0];
  return from && from !== host ? 'other' : 'direct';
}

// Who it was isn't kept: only a keyed hash that is different tomorrow.
async function visitorOf(cfg, request) {
  const day = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
  const who = [day, request.headers.get('cf-connecting-ip') ?? '', request.headers.get('user-agent') ?? ''].join('|');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(cfg.tokenSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`view|${who}`)));
  return Array.from(sig.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Always 204: nothing on the page waits for it or says it failed.
async function countView(request, env, slug) {
  const done = new Response(null, { status: 204 });
  const cfg = config(env);
  const agent = request.headers.get('user-agent') ?? '';
  if (!cfg.supabaseUrl || !cfg.serviceKey || !cfg.tokenSecret || !agent || ROBOT.test(agent)) return done;
  const body = await request.json().catch(() => null);
  if (!['store', 'item', 'whatsapp'].includes(body?.kind)) return done;
  const code = /^[A-Za-z0-9]{4,10}$/.test(body.code ?? '') ? body.code : null;
  if (body.kind === 'item' && !code) return done;
  try {
    await db(cfg).rpc('record_store_view', {
      store_slug: slug,
      p_kind: body.kind,
      p_code: body.kind === 'store' ? null : code,
      p_visitor: await visitorOf(cfg, request),
      p_source: sourceOf({ utm: body.utm, ref: body.ref, agent, host: new URL(request.url).hostname }),
    });
  } catch (err) {
    console.warn('view not counted:', err?.message ?? err);
  }
  return done;
}

async function lookup(env, code) {
  const cfg = config(env);
  if (!cfg.supabaseUrl || !cfg.serviceKey) return null;

  // The same function the browser calls: one row, by code, with the columns
  // that are safe to show a stranger. Going through it rather than reading
  // `products` directly means the column list is defined in one place.
  const rows = await db(cfg).rpc('public_product', { code });
  return rows?.[0] ?? null;
}

function condition(value) {
  return (
    { brand_new: 'Brand new', excellent: 'Excellent condition', good: 'Good condition', fair: 'Fair condition' }[
      value
    ] ?? value
  );
}

function formatNaira(amount) {
  const n = Math.round(Number(amount) || 0);
  return `₦${n.toLocaleString('en-NG')}`;
}
