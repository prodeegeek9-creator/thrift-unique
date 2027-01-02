import { supabase } from './supabase.js';
import { callWorker } from './api.js';

// Listings.
//
// Every query here filters on tenant_id explicitly, and that is not
// belt-and-braces — it is required for correctness. RLS returns the rows for
// *every* tenant the signed-in person belongs to, so a seller running two
// stores would see both catalogues merged into one grid without it. The policy
// decides what they are allowed to see; this decides which store they are
// looking at.

// The grid. No description — the cards do not show one, and descriptions are
// the longest column on the table.
const LIST_COLUMNS =
  'id, public_code, title, description, price, condition, images, status, ' +
  'quantity_available, sold_at, created_at, variant_label';

// The editor needs the negotiation settings and the body copy as well.
const DETAIL_COLUMNS =
  LIST_COLUMNS + ', description, category, allow_negotiation, min_discount_pct, updated_at, ' +
  'template_id, attributes, videos, low_stock_at, variants:product_variants(id, number, name, price, quantity)';

// The filter chips are All / Active / Sold, so 'draft' and 'archived' ("Off
// sale") are reached by asking for them. A draft is one saved for later on WhatsApp, or a
// row of an imported file with something missing; its chip shows when there
// are any.
const FILTERS = {
  all: ['draft', 'active', 'sold'],
  active: ['active'],
  sold: ['sold'],
  draft: ['draft'],
  archived: ['archived'],
};

export async function fetchListings(tenantId, { filter = 'all', search = '', ids = null } = {}) {
  // ids: only these (what is running low).
  if (!tenantId || ids?.length === 0) return [];

  let q = supabase
    .from('products')
    .select(LIST_COLUMNS)
    .eq('tenant_id', tenantId)
    .in('status', FILTERS[filter] ?? FILTERS.all)
    .order('created_at', { ascending: false });

  // Title only. A seller searching their own stock is looking for "denim", not
  // for a word buried in a paragraph they wrote three months ago — and an
  // ilike across description would need an index this table does not have.
  if (ids) q = q.in('id', ids);
  if (search.trim()) q = q.ilike('title', `%${search.trim()}%`);

  const { data, error } = await q;
  if (error) throw error;
  return data ?? [];
}

// The numbers on the filter chips: All (25), Active (18), Sold (7).
//
// head: true with count means Postgres returns the count and no rows at all,
// which is five cheap queries instead of pulling the whole catalogue to
// length-check it in the browser.
export async function fetchListingCounts(tenantId) {
  if (!tenantId) return { all: 0, active: 0, sold: 0, draft: 0, archived: 0 };

  const counts = await Promise.all(
    ['all', 'active', 'sold', 'draft', 'archived'].map(async (key) => {
      const { count, error } = await supabase
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .in('status', FILTERS[key]);
      if (error) throw error;
      return [key, count ?? 0];
    })
  );

  return Object.fromEntries(counts);
}

export async function fetchListing(tenantId, id) {
  if (!tenantId || !id) return null;

  // maybeSingle, not single: a bookmarked or hand-edited id is a page to
  // render, not an error to throw.
  const { data, error } = await supabase
    .from('products')
    .select(DETAIL_COLUMNS)
    .eq('tenant_id', tenantId)
    .eq('id', id)
    .maybeSingle();

  if (error) throw error;
  return data;
}

// Where each listing has been published, as { [productId]: { channel: row } }.
//
// One query for the whole page rather than one per card. The Listings grid
// shows four channel icons on every tile, and a request per tile is twenty-five
// requests on a page of twenty-five items.
export async function fetchChannelPosts(tenantId, productIds) {
  if (!tenantId || !productIds?.length) return {};

  const { data, error } = await supabase
    .from('listing_channel_posts')
    .select('product_id, channel, status, external_url, posted_at, error')
    .eq('tenant_id', tenantId)
    .in('product_id', productIds);

  if (error) throw error;

  const byProduct = {};
  for (const row of data ?? []) {
    (byProduct[row.product_id] ||= {})[row.channel] = row;
  }
  return byProduct;
}

// The kinds of listing to choose from, each with the fields it asks for.
export async function fetchTemplates() {
  const { data: templates, error } = await supabase
    .from('listing_templates')
    .select('id, name, uses_condition, title_example, active, version')
    .order('sort_order');
  if (error) throw error;

  const { data: versions, error: failed } = await supabase
    .from('listing_template_versions')
    .select('template_id, version, fields')
    .in('template_id', templates.map((t) => t.id));
  if (failed) throw failed;

  return templates.map((t) => ({
    ...t,
    fields: versions.find((v) => v.template_id === t.id && v.version === t.version)?.fields ?? [],
  }));
}

// The kind of thing this store listed last, which is nearly always the kind it
// is about to list.
// The sections this store's page already has, most used first, to pick from.
export async function fetchCategories(tenantId) {
  const { data, error } = await supabase
    .from('products')
    .select('category')
    .eq('tenant_id', tenantId)
    .not('category', 'is', null)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) throw error;
  const n = {};
  for (const { category } of data) n[category] = (n[category] ?? 0) + 1;
  return Object.keys(n).sort((a, b) => n[b] - n[a]);
}

export async function fetchLastTemplate(tenantId) {
  const { data, error } = await supabase
    .from('products')
    .select('template_id')
    .eq('tenant_id', tenantId)
    .not('template_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0]?.template_id ?? null;
}

// Adding a listing, or changing one (with an id). Through the Worker, which
// checks it against its template and writes the activity log with it
// (worker/routes/listings.js).
export const saveListing = (tenantId, listing) =>
  callWorker('/api/listings/save', { body: { tenant: tenantId, ...listing } });

// A file of listings (worker/routes/imports.js), and how the last ones went.
export const startImport = (tenantId, body) => callWorker('/api/imports', { body: { tenant: tenantId, ...body } });
export const fetchImports = async (tenantId) =>
  (await callWorker(`/api/imports?tenant=${tenantId}`, { method: 'GET' })).imports;

// Sold somewhere else: all of it.
export const markSold = (tenantId, id) =>
  callWorker('/api/listings/state', { body: { tenant: tenantId, id, state: 'sold' } });

// Archived rather than deleted: an order keeps its item.
export const archiveListing = (tenantId, id) =>
  callWorker('/api/listings/state', { body: { tenant: tenantId, id, state: 'archived' } });

// Posting a live listing to the store's WhatsApp Status. The bot does this by
// itself for items listed over WhatsApp; this is for items added here, or to
// post one again. Through the Worker, which holds the WAHA key.
export async function postListingToStatus(tenantId, id) {
  return callWorker('/api/listings/status', { body: { tenant: tenantId, id } });
}

// The one read that happens without a session, behind /p/:code.
//
// It takes no tenantId, which is the only function here that does not — a
// stranger following a shared link has no tenant and no account. The database
// function it calls is SECURITY DEFINER and looks up exactly one row by its
// code, because a plain anon SELECT on products would let anybody walk every
// tenant's catalogue.
export async function fetchPublicProduct(code) {
  if (!code) return null;

  const { data, error } = await supabase.rpc('public_product', { code });
  if (error) throw error;

  // The function returns a set, so an unknown or sold-out code comes back as
  // an empty array rather than an error. That is a page to render, not a throw.
  return data?.[0] ?? null;
}
