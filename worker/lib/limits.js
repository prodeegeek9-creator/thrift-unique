import { db, SupabaseError } from './supabase.js';

// What a store may use, and how much is left. The database decides (migration
// 0056): it refuses the save that would go over, so no route has to remember
// to check first. These read its answers.

const REFUSALS = ['limit_reached', 'stock_changed', 'consigned', 'pick_option'];

// The database's own words when it refused something, written for the seller;
// null for any other error. `hint` is one of REFUSALS.
export function refusalIn(err) {
  if (!(err instanceof SupabaseError)) return null;
  try {
    const body = JSON.parse(err.body);
    if (REFUSALS.includes(body?.hint)) return { hint: body.hint, message: body.message };
  } catch {
    // Not JSON: not one of ours.
  }
  return null;
}

export const entitlements = (cfg, tenantId) => db(cfg).rpc('tenant_entitlements', { target: tenantId });

// Counts a use of a monthly allowance (an AI listing, a generated image).
// Call it before spending the money. `ref` names the use, so a retry of the
// same one is not counted again. { ok: false } means the store has none left.
export const consumeUsage = (cfg, tenantId, meter, ref, quantity = 1) =>
  db(cfg).rpc('consume_usage', { target: tenantId, p_meter: meter, p_quantity: quantity, p_ref: ref });
