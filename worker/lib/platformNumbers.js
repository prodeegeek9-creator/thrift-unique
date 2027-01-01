import { db } from './supabase.js';
import { platformNumbers, setPlatformNumbers } from './activeNumber.js';

// Vendwyze's own WhatsApp numbers (migration 0058): the one stores list
// through, and the spares. Read at the start of a request and kept for a few
// seconds, like the plans (lib/plans.js), so moving to a spare is a button in
// the console and not a deploy.

const TTL = 30_000;
let readAt = 0;

export async function loadPlatformNumbers(cfg, { fresh = false, now = Date.now() } = {}) {
  if (!fresh && now - readAt < TTL) return platformNumbers();
  readAt = now;
  try {
    const rows = await db(cfg).select('platform_numbers', 'select=session,label,phone,active&order=created_at.asc');
    if (Array.isArray(rows)) setPlatformNumbers(rows);
  } catch (err) {
    // The last ones read still stand, and before any were read, WAHA_SESSION.
    console.error('platform numbers not read:', err?.message ?? err);
  }
  return platformNumbers();
}

// A message to a spare is answered by that spare, so nobody who still has the
// old number is left talking to nothing.
export const isPlatformSession = (cfg, session) =>
  Boolean(session) && (session === cfg.wahaSession || platformNumbers().some((n) => n.session === session));

// For tests.
export function usePlatformNumbers(rows = []) {
  setPlatformNumbers(rows);
  readAt = rows.length ? Date.now() : 0;
}
