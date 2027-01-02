import { db } from '../lib/supabase.js';
import { staleness } from '../lib/bot.js';
import { adjustStock, withOptions } from '../lib/stock.js';
import { saveListing } from '../lib/saveListing.js';
import { refusalIn } from '../lib/limits.js';
import { SAY, commandAnswer, commandTurn, stockMessage } from '../lib/aiListing.js';
import { matchStockWords, readStockWords } from '../lib/stockWords.js';
import { persist, say } from './waha.js';

// Stock changes typed to Vendwyze's WhatsApp number: "mark the iPhone 15 Pro
// as sold", "how many gowns are left?". The words are lib/stockWords.js and
// the questions are commandTurn() in lib/aiListing.js; this reads the store's
// listings and makes the change once they say YES. Shared by stores with AI
// listings (routes/aiBot.js) and without.

export const MAX_CATALOG = 200;
const RECENT_OFF = 40;
const COLUMNS = 'id,public_code,title,price,quantity_available,held_until,status,variant_label';

// What is on sale, newest first, then what lately stopped being: that can be
// restocked or put back by name too.
export async function loadCatalog(cfg, tenantId) {
  const [live, off] = await Promise.all([
    db(cfg).select('products', `tenant_id=eq.${tenantId}&status=eq.active&select=${COLUMNS}&order=created_at.desc&limit=${MAX_CATALOG}`),
    db(cfg).select('products', `tenant_id=eq.${tenantId}&status=in.(sold,archived)&select=${COLUMNS}&order=updated_at.desc&limit=${RECENT_OFF}`),
  ]);
  return withOptions(cfg, tenantId, [...live, ...off]);
}

export async function countItems(cfg, tenantId) {
  const rows = await db(cfg).select('products', `tenant_id=eq.${tenantId}&status=eq.active&select=id&limit=1000`);
  return rows.length;
}

// How many are for sale: counted again only when the list was cut short.
export async function stockAnswer(cfg, tenantId, codes, catalog) {
  const live = catalog.filter((p) => p.status === 'active').length;
  return stockMessage(codes, catalog, { total: live < MAX_CATALOG ? live : await countItems(cfg, tenantId) });
}

// A change the seller said YES to. → what to tell them.
export async function applyChange(cfg, tenantId, { product, patch, stock, done }) {
  try {
    // Against the stock they were shown: one may have sold since.
    if (stock) await adjustStock(cfg, tenantId, product.id, { ...stock, source: 'whatsapp' });
    else await saveListing(cfg, tenantId, patch, { id: product.id, source: 'whatsapp', expectQuantity: product.quantity_available });
    return done;
  } catch (err) {
    const refused = refusalIn(err);
    if (refused?.hint === 'stock_changed') return `*${product.title}* has just changed: one may have sold. Tell me again what to do.`;
    if (refused) return `${refused.message}${refused.hint === 'limit_reached' && cfg.publicOrigin ? `\n\n${cfg.publicOrigin}/billing` : ''}`;
    console.error('listing change failed:', err?.message ?? err);
    return "I couldn't make that change. Please try again in a moment.";
  }
}

// A message about stock, as a result to save and send, or null when it isn't
// one. `adding` words with nothing to match are left alone: "add black gown"
// is somebody listing one.
export async function readStock(cfg, tenantId, text, { catalog = null, sure = false } = {}) {
  const readings = readStockWords(text);
  if (!readings.length) return null;
  const items = catalog ?? (await loadCatalog(cfg, tenantId));
  const meant = matchStockWords(readings, items);
  if (!meant) return sure && readings.some((r) => r.action && r.action !== 'add') ? { state: 'idle', draft: {}, replies: [SAY.noItem] } : null;
  if (meant.question) return { state: 'idle', draft: {}, replies: [await stockAnswer(cfg, tenantId, meant.items, items)] };
  return commandTurn(meant, items);
}

// One message to a store without AI listings. True when it was about stock,
// and by then answered.
export async function stockTurn(cfg, tenant, chat, conversation, event) {
  const text = String(event.body ?? '').trim();
  if (!text || event.hasMedia) return false;
  const state = !conversation || staleness(conversation, {}) ? 'idle' : conversation.state;
  if (!['idle', 'ai_command'].includes(state)) return false;

  let result = null;
  if (state === 'ai_command') result = commandAnswer(conversation.draft, text, await loadCatalog(cfg, tenant.id));
  result ??= await readStock(cfg, tenant.id, text, { sure: true });
  if (!result) {
    // Something else: whatever was waiting for its YES is off.
    if (state === 'ai_command') await persist(cfg, tenant, chat, conversation, { state: 'idle', draft: {} });
    return false;
  }
  await persist(cfg, tenant, chat, conversation, result);
  const replies = result.apply ? [await applyChange(cfg, tenant.id, result.apply)] : result.replies;
  for (const reply of replies) await say(cfg, tenant, chat, reply);
  return true;
}
