// Telling people listing is back (migration 0054).
//
// While a pet store has listings paused (the pet_listings_paused flag), each
// person who tries to list is kept in pet_waitlist (routes/waha.js, petPaused).
// Once a minute this looks for people still waiting at stores that have
// reopened, and sends each, from the store's own number, a message that
// listing is back on and how to start. Nothing is sent while the store is
// still paused, so turning the flag off is all it takes.
//
// Once, because these are messages to somebody who has not just written: a
// row is claimed before anything is sent, and a claim that never finishes is
// left alone rather than sent again.

import { require_ } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { petBackMessage } from '../lib/petIntake.js';
import { say, petListingsPaused } from './waha.js';

const MAX_ATTEMPTS = 3;
const TENANT_COLUMNS = 'id,slug,name,status,waha_session,waha_status,billing_status,whatsapp_number';

// A few a minute, so a long list goes out paced rather than in one burst from the store's number.
export async function alertPetWaitlist(env, { limit = 10 } = {}) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');

  const pending = await db(cfg).select(
    'pet_waitlist',
    `status=eq.pending&attempts=lt.${MAX_ATTEMPTS}&select=id,tenant_id,chat_id,attempts&order=created_at.asc&limit=${limit}`
  );
  if (!pending.length) return null;

  // Each store once: is it reopened and able to send?
  const tenants = new Map();
  const out = { sent: 0, failed: 0, waiting: 0 };
  for (const row of pending) {
    if (!tenants.has(row.tenant_id)) {
      const tenant = await db(cfg).one('tenants', `id=eq.${row.tenant_id}&select=${TENANT_COLUMNS}`);
      const on = tenant && (await db(cfg).one('tenant_features', `tenant_id=eq.${tenant.id}&flag=eq.pet_listings&select=enabled`));
      const ready = tenant && on?.enabled && tenant.waha_session && tenant.status !== 'suspended' && tenant.billing_status !== 'paused';
      tenants.set(row.tenant_id, ready && !(await petListingsPaused(cfg, tenant)) ? tenant : null);
    }
    const tenant = tenants.get(row.tenant_id);
    // Still paused (or not set up to send): they keep waiting, untouched.
    if (!tenant) {
      out.waiting += 1;
      continue;
    }

    // Claimed first: a second sweep starting while this one is slow finds nothing to take.
    const claimed = await db(cfg).update('pet_waitlist', `id=eq.${row.id}&status=eq.pending`, { status: 'sending' });
    if (!claimed?.length) continue;

    try {
      const sent = await say(cfg, tenant, row.chat_id, petBackMessage({ store: tenant.name }), { session: tenant.waha_session });
      const attempts = row.attempts + 1;
      if (!sent) {
        // WhatsApp refused it; say() sent nothing, so trying again cannot double-send.
        await db(cfg).update(
          'pet_waitlist',
          `id=eq.${row.id}`,
          { status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', attempts, error: 'WhatsApp did not take the message' },
          { returning: false }
        );
        out.failed += 1;
        continue;
      }
      await db(cfg).update(
        'pet_waitlist',
        `id=eq.${row.id}`,
        { status: 'sent', attempts, sent_at: new Date().toISOString(), error: null },
        { returning: false }
      );
      out.sent += 1;
    } catch (err) {
      console.error('pet waitlist alert failed:', err?.message ?? err);
      // Left in 'sending': we cannot know whether it went, and two messages are worse than none.
      out.failed += 1;
    }
  }
  return out.sent || out.failed ? out : null;
}
