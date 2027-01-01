import { db } from './supabase.js';

// What is down: a WhatsApp number, or the AI (service_health, migration 0058).
// The console shows it, and routes/healthCheck.js tells somebody.
//
// Recording it never fails whoever noticed.

export async function markDown(cfg, key, detail, { tenantId = null } = {}) {
  const note = String(detail ?? '').slice(0, 300);
  const now = new Date().toISOString();
  try {
    const hit = await db(cfg).update('service_health', `key=eq.${encodeURIComponent(key)}&ok=eq.false`, { detail: note, checked_at: now });
    if (hit.length) return;
    await db(cfg).insert(
      'service_health',
      { key, tenant_id: tenantId, ok: false, detail: note, down_since: now, alerted_at: null, checked_at: now },
      { onConflict: 'key', merge: true, returning: false }
    );
  } catch (err) {
    console.error('health not recorded:', key, err?.message ?? err);
  }
}

// → the row as it was, if it was down.
export async function markUp(cfg, key) {
  try {
    const query = `key=eq.${encodeURIComponent(key)}&ok=eq.false`;
    const was = await db(cfg).one('service_health', `${query}&select=key,tenant_id,down_since,alerted_at`);
    if (was) {
      await db(cfg).update('service_health', query, { ok: true, detail: null, checked_at: new Date().toISOString() }, { returning: false });
    }
    return was;
  } catch (err) {
    console.error('health not recorded:', key, err?.message ?? err);
    return null;
  }
}
