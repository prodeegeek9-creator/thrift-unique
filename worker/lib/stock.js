import { db } from './supabase.js';

export { itemName, priceOfOption } from './options.js';

// Stock, and a listing's options (sizes, colours): migration 0059.
//
// products.quantity_available is what is left; for a listing with options it
// is their total, and each option's own number is in product_variants. Every
// change leaves a line in inventory_movements, written by the database.
//
// Nothing here or anywhere else in the Worker should set a quantity directly:
// saveListing() for an edit, reservations.js for an order, and adjustStock()
// for the rest.

export const MAX_QUANTITY = 9999;
export const MAX_OPTIONS = 30;
const OPTION_COLUMNS = 'id,product_id,number,name,price,quantity';

// More, fewer or exactly so many. `delta` or `set`, not both.
//   variantId  the option, for a listing that has them
//   reason     'restock', 'sold', 'count'; 'sale' and 'refund' for an order
//              made on a connected website
//   expect     the number the person was looking at: refused if it has moved
//   ref        names this change, so a retry of it does nothing
// → the products row as it is now.
export function adjustStock(cfg, tenantId, productId, { variantId = null, delta = null, set = null, reason = 'count', actor = null, source = 'dashboard', expect = null, ref = null }) {
  return db(cfg).rpc('adjust_stock', {
    p_tenant: tenantId, p_product: productId, p_variant: variantId, p_delta: delta, p_set: set,
    p_reason: reason, p_actor: actor, p_source: source, p_expect: expect, p_ref: ref,
  });
}

// A listing's options in order, [] when it has none.
export const optionsOf = (cfg, productId) =>
  db(cfg).select('product_variants', `product_id=eq.${productId}&select=${OPTION_COLUMNS}&order=number.asc`);

// The same for many listings: each gets `options` when it has any.
export async function withOptions(cfg, tenantId, products) {
  const having = products.filter((p) => p.variant_label);
  if (!having.length) return products;
  const rows = [];
  // In batches: the ids go in the address.
  for (let i = 0; i < having.length; i += 50) {
    const ids = having.slice(i, i + 50).map((p) => p.id).join(',');
    rows.push(...await db(cfg).select('product_variants', `tenant_id=eq.${tenantId}&product_id=in.(${ids})&select=${OPTION_COLUMNS}&order=number.asc&limit=1000`));
  }
  return products.map((p) => (p.variant_label ? { ...p, options: rows.filter((r) => r.product_id === p.id) } : p));
}
