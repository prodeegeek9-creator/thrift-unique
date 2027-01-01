import { db } from './supabase.js';
import { seal, unseal } from './seal.js';

// The site a pet store lists on (README, "Pets listed on the store's own site").
//
// PuppyPlace was the first, and its address and key are the Worker's own
// variables, which can only ever describe one site. A store can have a
// connection of its own instead (connections, kind 'pet_site'), made from
// those variables by the console's "Give it its own connection". A store
// without one, or whose key doesn't open, uses the variables as before, so
// undoing the move is deleting the row.
//
// Everything that talks to a pet site reads cfg.petListingsUrl and its
// neighbours; these hand it a cfg with that store's.

const COLUMNS = 'id,tenant_id,url,settings,credentials';
const about = (row) => `${row.tenant_id}:${row.id}`;

async function open(cfg, row) {
  const keys = await unseal(cfg, row.credentials, about(row));
  if (!keys?.key) {
    console.error(`pet site ${row.id}: its key does not open, using the Worker's own`);
    return cfg;
  }
  return {
    ...cfg,
    petListingsUrl: row.url, petListingsKey: keys.key,
    petSocialUrl: row.settings?.social_url ?? null, petSocialKey: keys.social_key ?? null,
  };
}

const find = (cfg, tenantId) =>
  db(cfg)
    .one('connections', `tenant_id=eq.${tenantId}&kind=eq.pet_site&status=eq.connected&select=${COLUMNS}`)
    .catch((err) => {
      console.error('pet site not read, using the Worker\'s own:', err?.message ?? err);
      return null;
    });

export async function withPetSite(cfg, tenantId) {
  const row = await find(cfg, tenantId);
  return row ? open(cfg, row) : cfg;
}

// Every cfg a pet site could be calling us with: for checking its key.
export async function petSites(cfg) {
  const rows = await db(cfg).select('connections', `kind=eq.pet_site&status=eq.connected&select=${COLUMNS}&limit=50`).catch(() => []);
  const sites = await Promise.all(rows.map(async (row) => ({ tenantId: row.tenant_id, cfg: await open(cfg, row) })));
  return sites.filter((site) => site.cfg.petListingsKey);
}

export async function petSiteState(cfg, tenantId) {
  const row = await find(cfg, tenantId);
  return { own: Boolean(row), url: row?.url ?? cfg.petListingsUrl };
}

// Moves a store onto a connection of its own, with what it uses today. The
// site is asked first, with that key, so a wrong one changes nothing.
export async function adoptPetSite(cfg, tenantId, actor) {
  if (!cfg.petListingsUrl || !cfg.petListingsKey) return { error: 'PET_LISTINGS_URL and PET_LISTINGS_KEY are not set on the Worker.' };
  let res;
  try {
    res = await fetch(`${cfg.petListingsUrl}/status?slugs=vendwyze-check`, {
      headers: { Authorization: `Bearer ${cfg.petListingsKey}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { error: "The site didn't answer. Nothing was changed." };
  }
  if (!res.ok) return { error: `The site answered ${res.status}. Nothing was changed.` };

  const id = crypto.randomUUID();
  const row = { id, tenant_id: tenantId };
  const credentials = await seal(cfg, { key: cfg.petListingsKey, social_key: cfg.petSocialKey }, about(row));
  await db(cfg).insert(
    'connections',
    {
      ...row, kind: 'pet_site', url: cfg.petListingsUrl, name: new URL(cfg.petListingsUrl).hostname, status: 'connected',
      auto_publish: false, settings: { social_url: cfg.petSocialUrl }, credentials, connected_at: new Date().toISOString(), created_by: actor,
    },
    { onConflict: 'tenant_id,kind,url', returning: false }
  );
  return { ok: true };
}

export const releasePetSite = (cfg, tenantId) => db(cfg).del('connections', `tenant_id=eq.${tenantId}&kind=eq.pet_site`);
