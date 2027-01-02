// The one origin that holds secrets.
//
// Everything the browser cannot be trusted with lives behind /api/: the
// service key, Paystack, WAHA, the Meta and TikTok OAuth tokens, escrow
// release, tenant provisioning. The bundle in dist/ talks to this and to
// Supabase-through-RLS, and to nothing else.

import { sendPetInvites } from './routes/petInvites.js';
import { sendPetResends } from './routes/petResends.js';
import { notifyLivePets } from './routes/petListings.js';
import { remindPetSellers } from './routes/petReminders.js';
import { alertPetWaitlist } from './routes/petWaitlist.js';
import { handlePetStoreSend } from './routes/petStore.js';
import { ensurePetCallEvents } from './routes/petCalls.js';
import { ConfigError } from './lib/env.js';
import { json } from './lib/http.js';
import { handlePaystackWebhook } from './routes/paystack.js';
import { handleAdmin } from './routes/admin.js';
import { getConfirmable, confirmReceipt } from './routes/confirm.js';
import { handleStorefront, renderHomePage, renderProductPage, renderStorePage, serveStoreDomain } from './routes/storefront.js';
import { handleStoreSettings } from './routes/storeSettings.js';
import { domainSweep } from './lib/domains.js';
import { releaseExpiredHolds, sendOwedPayouts, runBilling } from './routes/escrow.js';
import { handlePayouts } from './routes/payouts.js';
import { handleBilling } from './routes/billing.js';
import { handleWaha, consignorBankSweep } from './routes/waha.js';
import { finalizeDrafts } from './routes/photoReview.js';
import { reconcileSweep } from './lib/reconcile.js';
import { handleTeam } from './routes/team.js';
import { handleSignup } from './routes/signup.js';
import { handleSubmissions } from './routes/submissions.js';
import { handleListings } from './routes/listings.js';
import { publicPlans, storeEntitlements } from './routes/plans.js';
import { config } from './lib/env.js';
import { loadPlans } from './lib/plans.js';
import { activeNumber } from './lib/activeNumber.js';
import { loadPlatformNumbers } from './lib/platformNumbers.js';
import { finishWaitingChats, forgetOldInbox } from './routes/aiBot.js';
import { checkHealth } from './routes/healthCheck.js';
import { handleImports } from './routes/imports.js';
import { runJobs, forgetOldJobs } from './lib/jobs.js';
import { handleCheckout } from './routes/checkout.js';
import { handleOrders } from './routes/orders.js';

// The second cron in wrangler.jsonc. Cloudflare passes the expression that
// fired, which is how the two schedules are told apart.
export const EVERY_MINUTE = '* * * * *';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // A store's own web address shows that store and nothing else of ours.
      const onDomain = await serveStoreDomain(request, env, async () => {
        await readPlans(env);
        return api(request, env, path, ctx);
      });
      if (onDomain) return onDomain;

      if (path.startsWith('/api/')) {
        await readPlans(env);
        return await api(request, env, path, ctx);
      }

      // The homepage, indexable and with a proper preview.
      if (path === '/' && request.method === 'GET') {
        return await renderHomePage(request, env);
      }

      // A shared product link. The document is the same bundle everyone else
      // gets; what makes it worth rendering here is the link preview.
      const shared = path.match(/^\/p\/([A-Za-z0-9]{4,10})\/?$/);
      if (shared) {
        return await renderProductPage(request, env, shared[1]);
      }

      // A store's own page, /s/<slug>, for the same reason.
      const store = path.match(/^\/s\/([a-z0-9-]{3,40})\/?$/i);
      if (store) {
        return await renderStorePage(request, env, store[1].toLowerCase());
      }

      // Everything else: a real file if there is one, index.html if not.
      // not_found_handling in wrangler.jsonc does the second part.
      return await env.ASSETS.fetch(request);
    } catch (err) {
      // A missing secret is a deployment problem, not a bad request, and
      // saying so plainly saves a long hunt through logs.
      if (err instanceof ConfigError) {
        console.error('config:', err.message);
        return json({ error: 'Server is not configured' }, 503);
      }
      console.error('unhandled:', err?.stack || err);
      return json({ error: 'Something went wrong' }, 500);
    }
  },

  // The escrow deadline sweep. Schedule it in wrangler.jsonc — without a
  // trigger, held funds never release on their own and every order waits on a
  // buyer who may never come back.
  async scheduled(event, env, ctx) {
    await readPlans(env);

    // Every minute, and nothing else: items whose photos have all passed go
    // to their store (routes/photoReview.js). Must match wrangler.jsonc.
    if (event.cron === EVERY_MINUTE) {
      ctx.waitUntil(
        finalizeDrafts(env).then((r) => {
          if (r && (r.filed || r.failed || r.expired)) console.log(`draft filing: ${JSON.stringify(r)}`);
        })
      );
      // Queued work: first tries the request didn't get to, and retries (lib/jobs.js).
      ctx.waitUntil(
        runJobs(env)
          .then((r) => (r.done || r.retried || r.failed) && console.log(`jobs: ${JSON.stringify(r)}`))
          .catch((err) => console.error('jobs:', err?.message ?? err))
      );
      // Sellers' messages whose Worker died before answering (routes/aiBot.js).
      ctx.waitUntil(
        finishWaitingChats(env)
          .then((n) => n && console.log(`ai chats picked up: ${n}`))
          .catch((err) => console.error('ai chats:', err?.message ?? err))
      );
      // People waiting to be invited to list a pet (routes/petInvites.js).
      ctx.waitUntil(
        sendPetInvites(env)
          .then((r) => r && console.log(`pet invites: ${JSON.stringify(r)}`))
          .catch((err) => console.error('pet invites:', err?.message ?? err))
      );
      // Listings to send to the site again after it failed them (routes/petResends.js).
      ctx.waitUntil(
        sendPetResends(env)
          .then((r) => r && console.log(`pet resends: ${JSON.stringify(r)}`))
          .catch((err) => console.error('pet resends:', err?.message ?? err))
      );
      // Every fifth minute: the health check, and pet stores' WhatsApp told to
      // send call events (routes/petCalls.js). Applying it restarts the session for a few
      // seconds, and only the first time.
      if (new Date(event.scheduledTime ?? Date.now()).getUTCMinutes() % 5 === 0) {
        // Is every WhatsApp number still linked, and the AI answering (routes/healthCheck.js)?
        ctx.waitUntil(
          checkHealth(env, { now: new Date(event.scheduledTime ?? Date.now()) })
            .then((r) => r && console.log(`health: ${JSON.stringify(r)}`))
            .catch((err) => console.error('health:', err?.message ?? err))
        );
        ctx.waitUntil(
          ensurePetCallEvents(env)
            .then((r) => r && console.log(`pet call events: ${JSON.stringify(r)}`))
            .catch((err) => console.error('pet call events:', err?.message ?? err))
        );
        // Sellers who stopped at the photos, reminded once (routes/petReminders.js).
        ctx.waitUntil(
          remindPetSellers(env, { now: new Date(event.scheduledTime ?? Date.now()) })
            .then((r) => r && console.log(`pet reminders: ${JSON.stringify(r)}`))
            .catch((err) => console.error('pet reminders:', err?.message ?? err))
        );
      }
      // People who tried to list while listings were paused, told they are back (routes/petWaitlist.js).
      ctx.waitUntil(
        alertPetWaitlist(env)
          .then((r) => r && console.log(`pet waitlist: ${JSON.stringify(r)}`))
          .catch((err) => console.error('pet waitlist:', err?.message ?? err))
      );
      // Sellers whose pet the store has just approved (routes/petListings.js).
      ctx.waitUntil(
        notifyLivePets(env)
          .then((r) => r && console.log(`pet listings: ${JSON.stringify(r)}`))
          .catch((err) => console.error('pet listings:', err?.message ?? err))
      );
      return;
    }

    ctx.waitUntil(forgetOldInbox(env).catch((err) => console.error('old inbox:', err?.message ?? err)));
    // Stores' own domains on their way (lib/domains.js).
    ctx.waitUntil(
      domainSweep(config(env))
        .then((r) => r && console.log(`store domains: ${JSON.stringify(r)}`))
        .catch((err) => console.error('store domains:', err?.message ?? err))
    );
    ctx.waitUntil(forgetOldJobs(env).catch((err) => console.error('old jobs:', err?.message ?? err)));
    ctx.waitUntil(
      releaseExpiredHolds(env)
        .then((r) => console.log(`escrow sweep: checked ${r.checked}, released ${r.released}`))
        // Then anything still owed: a store that has since added its bank
        // account, a transfer Paystack refused because the balance was short.
        .then(() => sendOwedPayouts(env))
        .then((r) => r && console.log(`payout sweep: checked ${r.checked}, sent ${r.sent}`))
        // And plan fees: invoices, reminders, auto-renew, pausing.
        .then(() => runBilling(env))
        .then((r) => r && console.log(`billing sweep: ${JSON.stringify(r)}`))
        // Payout account changes: the 2-hour confirmation, and expiry.
        .then(() => consignorBankSweep(env))
        .then((r) => r && console.log(`consignor bank sweep: ${JSON.stringify(r)}`))
        // Once a day: our books against Paystack's (lib/reconcile.js).
        .then(() => reconcileSweep(env, { now: new Date(event.scheduledTime ?? Date.now()) }))
        .then((r) => r && console.log(`reconciliation: ${JSON.stringify(r)}`))
    );
  },
};

// The plans and prices everything else asks for (lib/plans.js), and which of
// Vendwyze's WhatsApp numbers is in use (lib/platformNumbers.js). A Worker with
// no database configured answers for itself further on.
async function readPlans(env) {
  const cfg = config(env);
  if (cfg.supabaseUrl && cfg.serviceKey) await Promise.all([loadPlans(cfg), loadPlatformNumbers(cfg)]);
}

async function api(request, env, path, ctx) {
  const method = request.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204 });

  // The pet site sending a seller their log-in code or a notice (routes/petStore.js).
  if (path === '/api/pet-store/send' && method === 'POST') {
    return handlePetStoreSend(request, env);
  }

  if (path === '/api/paystack/webhook' && method === 'POST') {
    return handlePaystackWebhook(request, env);
  }

  // The operator console. Every route under here reads across tenants, which
  // nothing else in the system may do — the privilege comes from one check in
  // lib/operator.js and nowhere else.
  if (path.startsWith('/api/admin')) {
    return handleAdmin(request, env, path);
  }

  const confirm = path.match(/^\/api\/confirm\/(.+)$/);
  if (confirm) {
    const token = confirm[1];
    if (method === 'GET') return getConfirmable(token, env);
    if (method === 'POST') return confirmReceipt(token, env);
    return json({ error: 'Method not allowed' }, 405);
  }

  // WhatsApp: the listing bot's webhook, and the session a seller links by
  // scanning a QR code.
  if (path.startsWith('/api/waha')) {
    return handleWaha(request, env, path, ctx);
  }

  // Adding a colleague. Here rather than in the browser because a membership
  // needs a user_id, and resolving an email to one means reading auth.users.
  // A web account with no store yet: its WhatsApp code and progress.
  if (path.startsWith('/api/signup')) {
    return handleSignup(request, env, path);
  }

  if (path.startsWith('/api/team')) {
    return handleTeam(request, env, path);
  }

  // Approving or declining an item somebody brought to a store. Here because
  // both end in a WhatsApp message from the store's own session.
  if (path.startsWith('/api/submissions')) {
    return handleSubmissions(request, env, path);
  }

  // A store's own page: what it shows, and counting visits to it.
  if (path.startsWith('/api/storefront/')) {
    return handleStorefront(request, env, path);
  }

  // The dashboard's Store page screen.
  if (path.startsWith('/api/store-settings')) {
    return handleStoreSettings(request, env, path);
  }

  // The monthly plan fee: the Billing page and the pay page.
  if (path.startsWith('/api/billing')) {
    return handleBilling(request, env, path);
  }

  // A store's bank account, for its payouts.
  if (path.startsWith('/api/payouts')) {
    return handlePayouts(request, env, path);
  }

  // Buying: starting a Paystack payment, payment links, the return page.
  if (path.startsWith('/api/checkout')) {
    return handleCheckout(request, env, path);
  }

  // A store refunding one of its orders.
  if (path.startsWith('/api/orders')) {
    return handleOrders(request, env, path);
  }

  // Saving a listing, and posting it to the store's WhatsApp Status.
  if (path.startsWith('/api/listings')) {
    return handleListings(request, env, path, ctx);
  }

  // A spreadsheet of listings.
  if (path.startsWith('/api/imports')) {
    return handleImports(request, env, path, ctx);
  }

  // The number stores message, which the console can change.
  if (path === '/api/whatsapp-number' && method === 'GET') {
    return json({ phone: activeNumber()?.phone ?? null }, 200, { 'cache-control': 'public, max-age=60' });
  }

  // What is for sale, and what one store can use.
  if (path === '/api/plans' && method === 'GET') return publicPlans(env);
  if (path === '/api/entitlements' && method === 'GET') return storeEntitlements(request, env);

  // Not built yet, and saying so is better than a 404 that reads like a typo.
  //
  // The Meta and TikTok OAuth flows need an app review and an audit before
  // they can be tested against anything real, so they are deliberately absent
  // rather than written blind — see the README.
  if (
    path.startsWith('/api/oauth/') ||
    path.startsWith('/api/publish/') ||
    path.startsWith('/api/tenants/')
  ) {
    return json({ error: 'Not implemented yet' }, 501);
  }

  return json({ error: 'Not found' }, 404);
}
