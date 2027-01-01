import { config } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { escapeHtml, summarise } from '../lib/http.js';
import { publicUrl } from '../lib/media.js';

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
export async function renderProductPage(request, env, code) {
  const product = await lookup(env, code).catch(() => null);
  if (!product) return plain(request, env);

  const html = await appShell(request, env);
  if (!html) return plain(request, env);
  const origin = new URL(request.url).origin;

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
  ];

  if (image) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(image)}">`,
      `<meta name="twitter:image" content="${escapeHtml(image)}">`,
      `<meta property="og:image:alt" content="${escapeHtml(product.title)}">`
    );
  }

  // The document ships `noindex` by default to keep the dashboard out of
  // search. A shared product link is the one page that wants the opposite, so
  // the default is replaced rather than added to.
  const body = html
    .replace(/<meta\s+name="robots"[^>]*>/i, '<meta name="robots" content="index, follow">')
    .replace(/<title>[^<]*<\/title>/i, '')
    .replace('</head>', `${tags.join('\n    ')}\n  </head>`);

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Short, because a listing sells and the card should stop showing it
      // soon after. Long enough that a link going round a group chat is not
      // one database read per tap.
      'cache-control': 'public, max-age=60, s-maxage=300',
    },
  });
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

  const body = html
    .replace(/<meta\s+name="robots"[^>]*>/i, '<meta name="robots" content="index, follow">')
    .replace(/<title>[^<]*<\/title>/i, '')
    .replace('</head>', `${tags.join('\n    ')}\n  </head>`);

  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
  });
}

// GET /s/:slug — a store's own page, rendered at the edge for the same
// reason: the link a store shares in its bio or a group chat should arrive as
// its name and a photo, not a bare URL.
export async function renderStorePage(request, env, slug) {
  const store = await lookupStore(env, slug).catch(() => null);
  // A paused store answers { paused: true } with no name: nothing to preview.
  if (!store?.name) return plain(request, env);

  const html = await appShell(request, env);
  if (!html) return plain(request, env);
  const origin = new URL(request.url).origin;
  const cfg = config(env);

  const count = store.products?.length ?? 0;
  const description = count
    ? `${count} item${count === 1 ? '' : 's'} for sale. Order on WhatsApp, payment protected by Vendwyze.`
    : 'Order on WhatsApp, payment protected by Vendwyze.';
  const image = publicUrl(cfg, store.logo_url) ?? publicUrl(cfg, store.products?.[0]?.image);

  const tags = [
    `<title>${escapeHtml(store.name)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(store.name)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(`${origin}/s/${store.slug}`)}">`,
    `<meta property="og:site_name" content="${escapeHtml(store.name)}">`,
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
  ];
  if (image) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(image)}">`,
      `<meta name="twitter:image" content="${escapeHtml(image)}">`
    );
  }

  const body = html
    .replace(/<meta\s+name="robots"[^>]*>/i, '<meta name="robots" content="index, follow">')
    .replace(/<title>[^<]*<\/title>/i, '')
    .replace('</head>', `${tags.join('\n    ')}\n  </head>`);

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=60, s-maxage=300',
    },
  });
}

async function lookupStore(env, slug) {
  const cfg = config(env);
  if (!cfg.supabaseUrl || !cfg.serviceKey) return null;
  return db(cfg).rpc('public_store', { store_slug: slug });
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
