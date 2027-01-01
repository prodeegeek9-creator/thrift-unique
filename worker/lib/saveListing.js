import { db } from './supabase.js';

// Every new or changed listing goes through save_listing() in the database
// (migration 0056): the listing, its line in the store's activity log and the
// jobs it needs are written together or not at all.
//
//   source  where it came from: 'dashboard', 'whatsapp', 'admin'
//   actor   the signed-in person, when there is one
//   jobs    [{ kind, payload?, max_attempts? }], given the listing's id
export function saveListing(cfg, tenantId, fields, { id = null, actor = null, source = 'dashboard', expectQuantity = null, jobs = [] } = {}) {
  return db(cfg).rpc('save_listing', {
    p_tenant: tenantId,
    p_fields: fields,
    p_id: id,
    p_actor: actor,
    p_source: source,
    p_expect_quantity: expectQuantity,
    p_jobs: jobs,
  });
}
