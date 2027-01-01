// Configuration, read and checked in one place.
//
// A Worker route that discovers halfway through a payment webhook that a
// secret is missing has already told Paystack "200 OK" or left an order in a
// half-written state. Everything that needs config asks for it up front and
// fails before touching anything.

import { activeNumber } from './activeNumber.js';

export function config(env) {
  // Accepts both spellings. The Pages/Workers build already sets the VITE_
  // names so the bundle can be built; reading them here means a deployment
  // does not need a second copy of the same URL under a different name.
  const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;

  return {
    supabaseUrl: url ? url.replace(/\/+$/, '') : null,
    serviceKey: env.SUPABASE_SERVICE_KEY || null,
    tokenSecret: env.TOKEN_SECRET || null,
    // Paystack signs webhooks with the secret key itself — there is no
    // separate webhook secret, whatever the dashboard's wording suggests.
    paystackKey: env.PAYSTACK_SECRET_KEY || null,

    // The canonical origin this app is served on, without a trailing slash.
    //
    // It is what a shared product link points at, where WAHA is told to
    // deliver webhooks, and where a newly invited colleague lands. Not a
    // secret — it is in every link the product sends — so it belongs in
    // wrangler.jsonc under `vars`, versioned and deployed with the code,
    // rather than in a dashboard where nobody can see it.
    //
    // Optional, because a Worker already knows what origin it was reached on:
    // see originOf(). Setting it explicitly pins the canonical domain, which
    // matters once the app answers on more than one (a workers.dev URL and a
    // real domain), so that links always name the one people should see.
    publicOrigin: env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN.replace(/\/+$/, '') : null,

    // Stores' own web addresses, through Cloudflare for SaaS (lib/domains.js):
    // the zone they are added to, the name each store's record points under
    // (stores.vendwyze.com), and a token that may edit that zone's SSL and
    // Certificates. The token is a Worker secret; the other two are `vars`.
    // Any one missing and the whole thing is off.
    cloudflareZone: env.CLOUDFLARE_ZONE_ID ? env.CLOUDFLARE_ZONE_ID.trim() : null,
    customDomainTarget: env.CUSTOM_DOMAIN_TARGET ? env.CUSTOM_DOMAIN_TARGET.trim().toLowerCase() : null,
    cloudflareToken: env.CLOUDFLARE_API_TOKEN ? env.CLOUDFLARE_API_TOKEN.trim() : null,

    // WAHA — the self-hosted WhatsApp HTTP API. Base URL of the server, and
    // the key it checks on every call.
    wahaUrl: env.WAHA_URL ? env.WAHA_URL.replace(/\/+$/, '') : null,
    wahaKey: env.WAHA_API_KEY || null,

    // The platform's own WhatsApp session: the number sellers message to add
    // an item. Distinct from a tenant's session, which is the seller's own
    // WhatsApp and exists to post to their Status — see routes/waha.js.
    //
    // The console can move to a spare number (lib/platformNumbers.js), and its
    // choice wins over the variable.
    wahaSession: activeNumber()?.session ?? (env.WAHA_SESSION || 'ut-platform'),

    // What the platform session's webhook carries. Tenant sessions each get
    // their own secret in tenants.waha_secret; this one has no tenant to hang
    // off, so it is configuration.
    wahaWebhookSecret: env.WAHA_WEBHOOK_SECRET || null,

    // The photo-check service (a separate Python app on its own server) that
    // runs the plain-code checks on each photo of an item brought to a store,
    // before the review worker labels its shots. Base URL, no trailing slash;
    // the Worker calls <url>/check. Not a secret, so wrangler.jsonc `vars`.
    // The key it checks is: PHOTO_CHECK_KEY, a Worker secret, the same value
    // as PHOTO_CHECK_KEY in that service's .env.
    //
    // Both unset means the photo-review intake is off for every store,
    // whatever their photo_review flag says.
    photoCheckUrl: env.PHOTO_CHECK_URL ? env.PHOTO_CHECK_URL.replace(/\/+$/, '') : null,
    photoCheckKey: env.PHOTO_CHECK_KEY || null,

    // Where a store with the pet_listings flag sends the pets people list
    // through its WhatsApp (lib/petIntake.js) — PuppyPlace's
    // /api/seller-listings — and the key that site checks. The URL is not a
    // secret (wrangler.jsonc `vars`); PET_LISTINGS_KEY is a Worker secret, the
    // same value as SELLER_API_KEY on the site. Both unset means the pet
    // intake is off for every store, whatever their flag says.
    petListingsUrl: env.PET_LISTINGS_URL ? env.PET_LISTINGS_URL.trim() : null,
    petListingsKey: env.PET_LISTINGS_KEY ? env.PET_LISTINGS_KEY.trim() : null,
    // Where an approved pet is sent to be posted on the store's Facebook page
    // and Instagram before the seller is told (routes/petListings.js): n8n's
    // "Puppyplace Social Posting — Approved Pets" webhook. Not a secret
    // (wrangler.jsonc `vars`); it only posts a pet that is live on the site,
    // once. Unset means nothing is posted and the seller gets the pages only.
    petSocialUrl: env.PET_SOCIAL_URL ? env.PET_SOCIAL_URL.trim() : null,
    petSocialKey: env.PET_SOCIAL_KEY ? env.PET_SOCIAL_KEY.trim() : null,
    // How long to wait between asking WAHA again for a photo it had not fetched yet.
    mediaRetryMs: env.MEDIA_RETRY_MS != null && env.MEDIA_RETRY_MS !== '' ? Number(env.MEDIA_RETRY_MS) : 1500,

    // Looking at the photos of a pet being listed (lib/petVision.js): OpenAI,
    // as the item photo review does. OPENAI_API_KEY is a Worker secret (the
    // same key the photo-review service uses is fine); without it the photos
    // are saved and listed unchecked, and the owner is told so. The model and
    // photo size can be changed; the three prices, in US dollars per million
    // tokens, are the same ones the photo-review service takes, and put a cost
    // on each call in the AI log (without them only the tokens are kept).
    openaiKey: env.OPENAI_API_KEY ? env.OPENAI_API_KEY.trim() : null,
    // Reading listings out of what sellers send (lib/ai.js).
    aiModel: env.AI_MODEL ? env.AI_MODEL.trim() : null,
    aiImageDetail: ['low', 'high', 'auto'].includes(env.AI_IMAGE_DETAIL) ? env.AI_IMAGE_DETAIL : null,
    aiTranscribeModel: env.AI_TRANSCRIBE_MODEL ? env.AI_TRANSCRIBE_MODEL.trim() : null,
    priceTranscribe: env.OPENAI_PRICE_TRANSCRIBE_PER_MINUTE ? Number(env.OPENAI_PRICE_TRANSCRIBE_PER_MINUTE) : NaN,
    // How long a chat must be quiet before what was sent is read as one thing.
    aiQuietMs: env.AI_QUIET_MS != null && env.AI_QUIET_MS !== '' ? Number(env.AI_QUIET_MS) : null,
    // Told when a WhatsApp number or the AI goes down, besides WhatsApp itself:
    // a POST of { title, text }. An n8n webhook that sends an email, say. The
    // address is the only key it has, so it is a Worker secret.
    alertWebhookUrl: env.ALERT_WEBHOOK_URL ? env.ALERT_WEBHOOK_URL.trim() : null,

    petVisionModel: env.PET_VISION_MODEL ? env.PET_VISION_MODEL.trim() : null,
    petVisionDetail: env.PET_VISION_DETAIL ? env.PET_VISION_DETAIL.trim().toLowerCase() : null,
    // The look at a pet listing's answers at the summary (lib/petDetails.js):
    // 'auto' asks the AI only when the plain rules cannot vouch for the answers,
    // 'always' asks it for every listing, 'off' never (the rules still run).
    petDetailsCheck: ['auto', 'always', 'off'].includes(String(env.PET_DETAILS_CHECK ?? '').trim().toLowerCase())
      ? String(env.PET_DETAILS_CHECK).trim().toLowerCase()
      : 'auto',
    priceInput: env.OPENAI_PRICE_INPUT_PER_M ? Number(env.OPENAI_PRICE_INPUT_PER_M) : NaN,
    priceCached: env.OPENAI_PRICE_CACHED_PER_M ? Number(env.OPENAI_PRICE_CACHED_PER_M) : NaN,
    priceOutput: env.OPENAI_PRICE_OUTPUT_PER_M ? Number(env.OPENAI_PRICE_OUTPUT_PER_M) : NaN,

    // Automate Naija's Supabase, which decides what a student's opt-in code
    // (AN-XXXXXX, sent to the platform number) means: lib/automateNaija.js.
    // The URL and the project's public anon key, neither a secret, so
    // wrangler.jsonc `vars`. Unset means an AN- code is an ordinary message.
    automateNaijaUrl: env.AUTOMATE_NAIJA_SUPABASE_URL ? env.AUTOMATE_NAIJA_SUPABASE_URL.trim().replace(/\/+$/, '') : null,
    automateNaijaKey: env.AUTOMATE_NAIJA_ANON_KEY ? env.AUTOMATE_NAIJA_ANON_KEY.trim() : null,

    // How long the bot shows "typing…" before a reply, in ms. Unset means a
    // beat scaled to the reply's length; 0 switches it off.
    wahaTypingMs:
      env.WAHA_TYPING_MS != null && env.WAHA_TYPING_MS !== '' ? Number(env.WAHA_TYPING_MS) : null,
  };
}

// Throws with the names that are missing, rather than letting a route fail
// later with a null dereference three frames deep.
export function require_(env, ...names) {
  const c = config(env);
  const missing = names.filter((n) => !c[n]);
  if (missing.length) {
    throw new ConfigError(`Missing configuration: ${missing.join(', ')}`);
  }
  return c;
}

export class ConfigError extends Error {}

// The origin to put in a link, for a handler that has a request in hand.
//
// A Worker is told what host it was reached on, so an unset PUBLIC_ORIGIN does
// not have to mean no link. Before this, a deployment that had not set it sent
// sellers a confirmation with the listing link quietly missing and dropped the
// redirect off an invitation, which reads as the app being broken rather than
// as a variable nobody set.
//
// The configured value still wins where there is one. A Host header is
// attacker-controlled in general; here it is bounded by the fact that
// Cloudflare only routes hosts you own to your Worker, but a canonical origin
// is still the thing to put in a link somebody else will open.
//
// The cron handler has no request and therefore no fallback — anything it
// needs an origin for has to be configured.
export function originOf(request, cfg) {
  if (cfg.publicOrigin) return cfg.publicOrigin;
  try {
    return new URL(request.url).origin;
  } catch {
    return null;
  }
}
