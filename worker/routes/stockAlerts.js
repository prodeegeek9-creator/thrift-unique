import { db } from '../lib/supabase.js';
import { chatId } from '../lib/waha.js';
import { itemName, optionsOf } from '../lib/stock.js';
import { say } from './waha.js';

// The 'stock.alert' job (lib/jobs.js): a store's stock_alerts that nobody has
// been told about, as one WhatsApp message to the owner. The database writes
// them as sales come in (migration 0059), and only for sales: somebody
// counting their own stock doesn't need telling.
export async function sendStockAlerts(cfg, job) {
  const tenantId = job.tenant_id;
  const [tenant, settings] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=id,name,status,billing_status,whatsapp_number`),
    db(cfg).one('inventory_settings', `tenant_id=eq.${tenantId}&select=alert_whatsapp`),
  ]);
  // Taken first, so two runs never send the same ones.
  const at = new Date().toISOString();
  const taken = await db(cfg).update('stock_alerts', `tenant_id=eq.${tenantId}&sent_at=is.null`, { sent_at: at });
  if (!taken.length || settings?.alert_whatsapp === false) return;
  const to = chatId(tenant?.whatsapp_number);
  if (!to || tenant.status !== 'active' || tenant.billing_status === 'paused') return;

  try {
    const lines = await linesFor(cfg, tenantId, taken);
    if (!lines.length) return;
    const where = cfg.publicOrigin ? `\n\nYour listings: ${cfg.publicOrigin}/dashboard/listings?status=low` : '';
    const text =
      `📦 *Stock check*\n\n${lines.map((l) => l.text).join('\n')}\n\n` +
      `Got more? Say how many, e.g. *restock ${lines[0].code} 5*.${where}`;
    if (!(await say(cfg, tenant, to, text))) throw new Error('WhatsApp did not take the message');
  } catch (err) {
    // For the next try.
    await db(cfg).update('stock_alerts', `id=in.(${taken.map((a) => a.id).join(',')})`, { sent_at: null }, { returning: false });
    throw err;
  }
}

const MAX_LINES = 15;

// As it is now: some may have been restocked, or sold further down, since.
async function linesFor(cfg, tenantId, alerts) {
  const ids = [...new Set(alerts.map((a) => a.product_id))];
  const products = await db(cfg).select('products', `tenant_id=eq.${tenantId}&id=in.(${ids.join(',')})&select=id,public_code,title,status,quantity_available,variant_label`);
  const lines = [];
  for (const p of products) {
    if (!['active', 'sold'].includes(p.status)) continue;
    const mine = alerts.filter((a) => a.product_id === p.id);
    const options = p.variant_label ? await optionsOf(cfg, p.id) : [];
    if (p.status === 'sold') {
      lines.push({ code: p.public_code + (options.length ? `-${options[0].number}` : ''), text: `• *${p.title}* has sold out, so it's off your store page.` });
      continue;
    }
    for (const variant of new Set(mine.map((a) => a.variant_id ?? null))) {
      const option = variant ? options.find((o) => o.id === variant) : null;
      if (variant ? !option : options.length) continue;
      const left = option ? option.quantity : p.quantity_available;
      if (left > Math.max(...mine.filter((a) => (a.variant_id ?? null) === variant).map((a) => a.quantity))) continue;
      const code = option ? `${p.public_code}-${option.number}` : p.public_code;
      lines.push({ code, text: `• *${itemName(p.title, { variant_name: option?.name })}*: ${left ? `${left} left` : 'sold out'}` });
    }
  }
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), { text: `…and ${lines.length - MAX_LINES} more.` }] : lines;
}
