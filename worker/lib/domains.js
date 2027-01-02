import { db } from './supabase.js';

// A store's own web address, through Cloudflare for SaaS (migration 0066).
//
// The store adds one DNS record: www.adasthrift.com → CNAME →
// <slug>.stores.vendwyze.com. That target is its own, so the record is both
// the routing and the proof, and nothing is asked of Cloudflare until it is
// there. Cloudflare then checks the address over HTTP by itself and makes the
// certificate, usually in a few minutes.
//
// Off until the Worker has all three of CLOUDFLARE_ZONE_ID,
// CUSTOM_DOMAIN_TARGET and CLOUDFLARE_API_TOKEN (README, "A store's own
// domain").

export class DomainError extends Error {}

export const domainsReady = (cfg) => Boolean(cfg.cloudflareZone && cfg.cloudflareToken && cfg.customDomainTarget);
export const targetFor = (cfg, slug) => (cfg.customDomainTarget ? `${slug}.${cfg.customDomainTarget}` : null);

// ── Which address is this? ───────────────────────────────────────────────────

const hostOf = (origin) => {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
};

// Vendwyze's own: where it is served now, workers.dev, and everything on the
// domain the targets live on (stores.vendwyze.com → vendwyze.com).
export function isPlatformHost(cfg, host) {
  const own = [hostOf(cfg.publicOrigin), cfg.customDomainTarget?.split('.').slice(-2).join('.'), 'workers.dev', 'localhost'];
  return own.some((h) => h && (host === h || host.endsWith(`.${h}`)));
}

// The store a request's address belongs to: { slug, on }, or null for
// Vendwyze's own. Remembered for a minute, so a page and its calls ask once.
const seen = new Map();
const KEEP_MS = 60_000;

export async function storeAt(cfg, host, now = Date.now()) {
  if (!domainsReady(cfg) || isPlatformHost(cfg, host)) return null;
  const kept = seen.get(host);
  if (kept && now - kept.at < KEEP_MS) return kept.store;
  const found = await db(cfg).rpc('store_for_domain', { p_hostname: host });
  const store = found?.slug ? found : null;
  if (seen.size > 500) seen.clear();
  seen.set(host, { at: now, store });
  return store;
}
export const forgetHost = (host) => seen.delete(host);

// ── What a store typed ───────────────────────────────────────────────────────

// adasthrift.com.ng is a bare domain, not a name on com.ng.
const SECOND_LEVEL = new Set(['com', 'co', 'org', 'net', 'gov', 'edu', 'ac', 'sch', 'name', 'mobi', 'web', 'firm', 'gen', 'ltd', 'i']);

// → { hostname, added } with www put in front of a bare domain, which can't
// carry the record. Throws a DomainError that says what to type.
export function readHostname(cfg, raw) {
  const typed = String(raw ?? '').trim().toLowerCase();
  let host;
  try {
    host = new URL(/^https?:\/\//.test(typed) ? typed : `https://${typed}`).hostname.replace(/\.$/, '');
  } catch {
    host = '';
  }
  const labels = host.split('.');
  const fine = labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && /^[a-z]{2,63}$/.test(labels.at(-1));
  if (!fine || labels.length < 2 || host.length > 240) {
    throw new DomainError('Type the address you own, e.g. www.adasthrift.com.');
  }
  const suffix = labels.at(-1).length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 2 : 1;
  if (labels.length === suffix) throw new DomainError('Type the address you own, e.g. www.adasthrift.com.');
  const added = labels.length === suffix + 1;
  const hostname = added ? `www.${host}` : host;
  if (isPlatformHost(cfg, hostname)) throw new DomainError('That address is Vendwyze\'s own. Type one you have bought.');
  return { hostname, added };
}

// ── The record ───────────────────────────────────────────────────────────────

// Asked over HTTPS, because a Worker has no other way to look a name up.
async function lookup(name, type) {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`DNS lookup answered ${res.status}`);
  return (await res.json()).Answer ?? [];
}

// null when the record is right, or what is wrong with it.
async function recordProblem(hostname, target) {
  const names = (await lookup(hostname, 'CNAME')).filter((a) => a.type === 5).map((a) => a.data.toLowerCase().replace(/\.$/, ''));
  if (names.includes(target)) return null;
  if (names.length) return `${hostname} points to ${names[0]} instead. Change the record's value to ${target}.`.slice(0, 300);
  if ((await lookup(hostname, 'A')).length) {
    return `${hostname} has a different kind of record. Delete it and add the CNAME below. If your domain is on Cloudflare, set the record to "DNS only".`;
  }
  return "We can't see the record yet. New records can take up to a day to show, but it's usually minutes.";
}

// ── Cloudflare ───────────────────────────────────────────────────────────────

// An HTTP check needs nothing more from the store once the record is there.
const SSL = { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } };

async function cloudflare(cfg, method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${cfg.cloudflareZone}/custom_hostnames${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.cloudflareToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await res.json().catch(() => ({}));
  if (res.ok && payload.success !== false) return payload.result;
  const err = new Error(`Cloudflare ${res.status}: ${payload.errors?.map((e) => `${e.code} ${e.message}`).join('; ') || 'no reason given'}`);
  err.status = res.status;
  throw err;
}

// The one this address already has, for a try that was cut off after
// Cloudflare made it and before we wrote its id down.
async function findOrCreate(cfg, hostname) {
  const existing = (await cloudflare(cfg, 'GET', `?hostname=${encodeURIComponent(hostname)}`))?.find((h) => h.hostname === hostname);
  return existing ?? cloudflare(cfg, 'POST', '', { hostname, ssl: SSL });
}

const GAVE_UP = ['moved', 'deleted'];

// One look at a store's address, moving it on as far as it will go.
// row: { tenant_id, hostname, status, cloudflare_id }. → { status, problem }
export async function checkDomain(cfg, row, slug) {
  const where = `tenant_id=eq.${row.tenant_id}&hostname=eq.${encodeURIComponent(row.hostname)}`;
  const save = async (patch) => {
    await db(cfg).update('storefront_domains', where, { ...patch, checked_at: new Date().toISOString() }, { returning: false });
    forgetHost(row.hostname);
    return { status: patch.status ?? row.status, problem: patch.problem ?? null };
  };

  const wrong = await recordProblem(row.hostname, targetFor(cfg, slug));
  if (wrong) return save({ problem: wrong });

  // This store's from here on, whoever had it before.
  let id = await db(cfg).rpc('claim_store_domain', { p_tenant: row.tenant_id, p_hostname: row.hostname });
  if (typeof id !== 'string') id = null;
  let made = id ? await cloudflare(cfg, 'GET', `/${id}`).catch((err) => { if (err.status === 404) return null; throw err; }) : null;
  made ??= await findOrCreate(cfg, row.hostname);
  if (made.id !== id) await db(cfg).update('storefront_domains', where, { cloudflare_id: made.id }, { returning: false });

  if (made.status === 'active' && made.ssl?.status === 'active') {
    return save({ status: 'active', problem: null, ...(row.status === 'active' ? {} : { active_at: new Date().toISOString() }) });
  }
  // Cloudflare stops looking after a while. The same settings again start it over.
  if (GAVE_UP.includes(made.status) || /timed_out$/.test(made.ssl?.status ?? '')) {
    await cloudflare(cfg, 'PATCH', `/${made.id}`, { ssl: SSL });
  }
  const said = made.ssl?.validation_errors?.[0]?.message ?? made.verification_errors?.[0] ?? null;
  return save({ status: 'issuing', problem: said ? `Still checking. Cloudflare says: ${said}`.slice(0, 300) : null });
}

// Cloudflare's side first: a row without a certificate is harmless, and a
// certificate nobody has written down would be there for good.
export async function removeDomain(cfg, row) {
  if (row.cloudflare_id && domainsReady(cfg)) {
    await cloudflare(cfg, 'DELETE', `/${row.cloudflare_id}`).catch((err) => { if (err.status !== 404) throw err; });
  }
  await db(cfg).del('storefront_domains', `tenant_id=eq.${row.tenant_id}&hostname=eq.${encodeURIComponent(row.hostname)}`);
  forgetHost(row.hostname);
}

// Hourly: addresses on their way, so the store doesn't have to keep the page
// open. One nobody has finished in two weeks is left for its owner to check.
export async function domainSweep(cfg, { now = Date.now(), limit = 15 } = {}) {
  if (!domainsReady(cfg)) return null;
  const since = new Date(now - 14 * 86_400_000).toISOString();
  const rows = await db(cfg).select(
    'storefront_domains',
    `status=in.(pending,issuing)&created_at=gt.${since}&select=tenant_id,hostname,status,cloudflare_id&order=checked_at.asc.nullsfirst&limit=${limit}`
  );
  const out = { checked: 0, active: 0, failed: 0 };
  for (const row of rows ?? []) {
    try {
      const tenant = await db(cfg).one('tenants', `id=eq.${row.tenant_id}&select=slug`);
      const { status } = await checkDomain(cfg, row, tenant.slug);
      out.checked += 1;
      if (status === 'active') out.active += 1;
    } catch (err) {
      out.failed += 1;
      console.error('store domain:', row.hostname, err?.message ?? err);
    }
  }
  return out.checked || out.failed ? out : null;
}
