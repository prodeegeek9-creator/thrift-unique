import { supabase } from './supabase.js';
import { callWorker } from './api.js';

// Stock, options (sizes, colours) and what has happened to them (migration
// 0059). Read here; changed through the Worker (worker/routes/listings.js).

// "Ankara gown (Large)": what an order was for.
export const withOption = (order) =>
  order?.variant_name && order.product ? { ...order, product: { ...order.product, title: `${order.product.title} (${order.variant_name})` } } : order;

// Every change to one listing's stock, newest first.
export async function fetchStockHistory(tenantId, productId) {
  const { data, error } = await supabase
    .from('inventory_movements')
    .select('id, variant_name, delta, balance, reason, source, created_at, order_id')
    .eq('tenant_id', tenantId)
    .eq('product_id', productId)
    .order('id', { ascending: false })
    .limit(50);
  if (error) throw error;

  // The order each sale was for, by its code. Without them the lines still say
  // what happened.
  const ids = [...new Set(data.map((m) => m.order_id).filter(Boolean))];
  const { data: orders } = ids.length ? await supabase.from('orders').select('id, order_code').in('id', ids) : { data: [] };
  return data.map((m) => ({ ...m, order_code: orders?.find((o) => o.id === m.order_id)?.order_code ?? null }));
}

const REASONS = {
  opening: 'Starting stock',
  sale: 'Sale',
  refund: 'Refunded, back in stock',
  sold: 'Marked as sold',
  restock: 'Stock added',
  count: 'Stock changed',
  options: 'Options changed',
  other: 'Stock changed',
};
const SOURCES = { whatsapp: 'on WhatsApp', website: 'on your website', admin: 'by Vendwyze support' };
export const movementLabel = (m) =>
  [REASONS[m.reason] ?? m.reason, m.order_code ?? SOURCES[m.source]].filter(Boolean).join(' · ');

// What is running low now: { [productId]: [{ variant_name, quantity }] }.
export async function fetchLowStock(tenantId) {
  if (!tenantId) return {};
  const { data, error } = await supabase.rpc('low_stock', { target: tenantId });
  if (error) throw error;
  const byProduct = {};
  for (const row of data ?? []) (byProduct[row.product_id] ||= []).push(row);
  return byProduct;
}

export async function fetchStockSettings(tenantId) {
  const { data, error } = await supabase.from('inventory_settings').select('low_stock_at, alert_whatsapp').eq('tenant_id', tenantId).maybeSingle();
  if (error) throw error;
  return data ?? { low_stock_at: 2, alert_whatsapp: true };
}

export const saveStockSettings = (tenantId, settings) =>
  callWorker('/api/listings/stock-settings', { body: { tenant: tenantId, ...settings } });

// So many more of a listing without options. One that had sold goes back on sale.
export const addStock = (tenantId, id, quantity) =>
  callWorker('/api/listings/stock', { body: { tenant: tenantId, id, delta: quantity } });

// One that was taken off sale. `quantity` is used when it has none left.
export const putBackOnSale = (tenantId, id, quantity) =>
  callWorker('/api/listings/state', { body: { tenant: tenantId, id, state: 'active', quantity } });

// For a buyer on an item's page: [{ label, number, name, price, available }].
export async function fetchPublicOptions(code) {
  const { data, error } = await supabase.rpc('public_variants', { code });
  if (error) throw error;
  return data ?? [];
}
