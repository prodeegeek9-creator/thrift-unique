import { db } from './supabase.js';
import { storeBytes } from './media.js';
import { refusalIn } from './limits.js';
import { GiveUp } from './giveUp.js';
import { SiteError, publicUrlOnly } from './sites/http.js';
import { ADAPTERS, CONNECTION, openSite } from './siteSync.js';

// Bringing in what a store's website already sells, so it can be run from
// WhatsApp too. A job (lib/jobs.js), a few products at a time: each one's
// photos are copied, and a Worker may only make so many calls in one go.
//
// A product becomes a listing that is tied to it: from then on a change on
// either side reaches the other. One the store has already listed here, with
// the same name and price, is tied to that listing instead of made twice.
// Running it again brings in only what is new.

const A_PAGE = 3;
const MAX_PHOTO = 8 * 1024 * 1024;

export async function runSiteImport(cfg, job) {
  const { connection_id: id, page = 1, quantity = 1, actor = null } = job.payload ?? {};
  const row = await db(cfg).one('connections', `id=eq.${id}&tenant_id=eq.${job.tenant_id}&select=${CONNECTION}`);
  if (row?.status !== 'connected') throw new GiveUp('the website is not connected');
  const site = await openSite(cfg, row);
  const adapter = ADAPTERS[row.kind];

  let found;
  try {
    found = await adapter.list(site, { page, size: A_PAGE });
  } catch (err) {
    if (err instanceof SiteError && err.kind !== 'down') throw new GiveUp(err.message);
    throw err;
  }

  const so = page === 1 ? { added: 0, drafts: 0, linked: 0 } : { added: 0, drafts: 0, linked: 0, ...row.refs?.import };
  const known = found.products.length
    ? await db(cfg).select('publications', `connection_id=eq.${id}&external_id=in.(${found.products.map((p) => p.external_id).join(',')})&select=external_id`)
    : [];
  const have = new Set(known.map((k) => k.external_id));

  for (const p of found.products.filter((x) => !have.has(x.external_id) && x.title)) {
    const counted = p.quantity != null;
    const sent = { title: p.title, description: p.description, price: p.price, quantity: counted ? p.quantity : p.in_stock ? quantity : 0, listed: true };
    const refs = counted ? {} : { uncounted: true };
    const link = (extra) =>
      db(cfg).rpc('link_website_product', { p_connection: id, p_external: p.external_id, p_url: p.external_url, p_actor: actor, ...extra });

    const twin = await db(cfg).one(
      'products',
      `tenant_id=eq.${row.tenant_id}&status=eq.active&title=eq.${encodeURIComponent(p.title)}&price=eq.${p.price}&select=id,images`
    );
    if (twin) {
      // Its photos stay as they are on both sides until they are changed here.
      if (await link({ p_sent: { ...sent, images: twin.images ?? [] }, p_refs: refs, p_product: twin.id })) so.linked += 1;
      continue;
    }

    const images = [];
    const ids = {};
    for (const image of p.images) {
      const path = await copyPhoto(cfg, row.tenant_id, image.url);
      if (!path) continue;
      images.push(path);
      ids[path] = image.id;
    }
    const fields = {
      title: p.title, description: p.description || null, price: p.price, condition: null, images,
      // None left still needs a listing to put more into.
      quantity_available: sent.quantity,
      status: !(p.price > 0) || !images.length ? 'draft' : sent.quantity > 0 ? 'active' : 'sold',
    };
    const args = { p_sent: { ...sent, images }, p_refs: { ...refs, images: ids } };
    let made;
    let status = fields.status;
    try {
      made = await link({ ...args, p_fields: fields });
    } catch (err) {
      // Over the plan's listings: kept as a draft, like a file import.
      if (!refusalIn(err)) throw err;
      status = 'draft';
      made = await link({ ...args, p_fields: { ...fields, status } });
    }
    if (made) so[status === 'draft' ? 'drafts' : 'added'] += 1;
  }

  const more = found.products.length === A_PAGE;
  const others = more || !adapter.countOthers ? null : await adapter.countOthers(site).catch(() => null);
  await db(cfg).update(
    'connections', `id=eq.${id}`,
    { refs: { ...site.refs, import: { ...so, seen: (page - 1) * A_PAGE + found.products.length, total: found.total, done: !more, ...(others ? { others } : {}) } } },
    { returning: false }
  );
  if (more) {
    await db(cfg).rpc('enqueue_job', {
      p_kind: 'site.import', p_tenant: row.tenant_id,
      p_payload: { connection_id: id, page: page + 1, quantity, actor }, p_dedupe: `site.import:${id}:${page + 1}`,
    });
  }
}

// From the website, never with its key.
async function copyPhoto(cfg, tenantId, address) {
  const url = publicUrlOnly(String(address ?? '').replace(/^http:/, 'https:'), cfg);
  if (!url) return null;
  try {
    const res = await fetch(url.href, { signal: AbortSignal.timeout(15_000), headers: { Accept: 'image/jpeg,image/png,image/webp' } });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!res.ok || (res.url && !publicUrlOnly(res.url, cfg)) || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) return null;
    if (Number(res.headers.get('content-length') ?? 0) > MAX_PHOTO) return null;
    return await storeBytes(cfg, tenantId, new Uint8Array(await res.arrayBuffer()), type);
  } catch (err) {
    console.warn('website photo:', err?.message ?? err);
    return null;
  }
}
