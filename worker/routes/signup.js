import { require_ } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { resolveUser, NotMember } from '../lib/member.js';
import { isOnSale, planPrice, plansOnSale } from '../lib/plans.js';
import { BARE_GREETING, CATEGORIES, DISCLAIMER_VERSION, MAX_BUSINESS_NAME, STORE_TYPES, termsLines } from '../lib/bot.js';

// A web account with no store yet (migration 0036).
//
//   GET /api/signup/me   the account's WhatsApp code, and how far its store
//                        has got: nothing yet, a sign-up in progress on
//                        WhatsApp, or waiting for the operator's approval
//   POST /api/signup/details  the store they want: its name, type, what it
//                        sells, the plan, and a yes to that plan's terms
//
// The store itself is opened on WhatsApp, from the number it will run on; the
// code is what ties that chat to this account (signupStep in lib/bot.js). With the
// details filled in here, that one message opens it; without them the bot asks.

// How long a yes to the terms waits for its WhatsApp message.
const DETAILS_DAYS = 30;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

export async function handleSignup(request, env, path) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  if (path === '/api/signup/me' && request.method === 'GET') return me(request, cfg);
  if (path === '/api/signup/details' && request.method === 'POST') return saveDetails(request, cfg);
  return json({ error: 'Not found' }, 404);
}

// What the page needs to ask the same questions the bot does.
const form = () => ({
  store_types: STORE_TYPES.map(({ value, label, about }) => ({ value, label, about })),
  categories: CATEGORIES,
  plans: plansOnSale().map((p) => ({ id: p.id, name: p.name, price: planPrice(p.id), summary: p.summary, terms: termsLines(p.id) })),
  terms_version: DISCLAIMER_VERSION,
});

// The details as the sign-up can use them, or null: a plan taken off sale,
// terms reworded since, or a yes given too long ago have to be asked again.
function usable(details, now = Date.now()) {
  if (!details?.accepted_at || details.terms_version !== DISCLAIMER_VERSION || !isOnSale(details.tier)) return null;
  return now - Date.parse(details.accepted_at) < DETAILS_DAYS * 86_400_000 ? details : null;
}

async function saveDetails(request, cfg) {
  let user;
  try {
    user = await resolveUser(request, cfg);
  } catch (err) {
    if (err instanceof NotMember) return json({ error: 'Sign in first.' }, 401);
    throw err;
  }
  const body = await request.json().catch(() => ({}));
  const name = String(body?.business_name ?? '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > MAX_BUSINESS_NAME || BARE_GREETING.test(name)) {
    return json({ error: `Your business name needs 2 to ${MAX_BUSINESS_NAME} characters.` }, 400);
  }
  if (!STORE_TYPES.some((t) => t.value === body.store_type)) return json({ error: 'Choose what kind of store it is.' }, 400);
  if (!CATEGORIES.some((c) => c.value === body.category)) return json({ error: 'Choose what you mostly sell.' }, 400);
  if (!isOnSale(body.tier)) return json({ error: 'Choose a plan.' }, 400);
  if (body.accept !== true) return json({ error: 'Your store needs a yes to the terms.' }, 400);
  if (body.terms_version !== DISCLAIMER_VERSION) {
    return json({ error: 'The terms have changed. Reload the page and read them again.' }, 409);
  }

  const details = {
    business_name: name,
    store_type: body.store_type,
    category: body.category,
    tier: body.tier,
    terms_version: DISCLAIMER_VERSION,
    accepted_at: new Date().toISOString(),
  };
  const [row] = await db(cfg).update('web_signup_codes', `user_id=eq.${user.userId}`, { details });
  // The code is made by /me, which the page always asks first.
  if (!row) return json({ error: 'Reload the page and try again.' }, 409);
  return json({ ok: true, details });
}

export const clearDetails = (cfg, userId) =>
  db(cfg).update('web_signup_codes', `user_id=eq.${userId}`, { details: null }, { returning: false });

async function me(request, cfg) {
  let user;
  try {
    user = await resolveUser(request, cfg);
  } catch (err) {
    if (err instanceof NotMember) return json({ error: 'Sign in first.' }, 401);
    throw err;
  }
  const email = String(user.email ?? '').toLowerCase();
  if (!email) return json({ error: 'This account has no email address.' }, 409);

  const store = await db(cfg).one('tenant_members', `user_id=eq.${user.userId}&select=tenant_id`);

  // One code per account, made the first time it's asked for.
  let row = await db(cfg).one('web_signup_codes', `user_id=eq.${user.userId}&select=code,used_at,details`);
  for (let i = 0; i < 4 && !row; i += 1) {
    row = await db(cfg).insert(
      'web_signup_codes',
      { user_id: user.userId, code: randomCode(), email },
      { onConflict: 'code' }
    );
    // Lost a race with this account's other tab: take the row it made.
    if (!row) row = await db(cfg).one('web_signup_codes', `user_id=eq.${user.userId}&select=code,used_at,details`);
  }
  if (!row) throw new Error('could not allocate a sign-up code');

  const signup = await db(cfg).one(
    'signups',
    `email=eq.${encodeURIComponent(email)}&select=state,business_name,updated_at&order=updated_at.desc`
  );

  return json({
    code: `VW-${row.code}`,
    hasStore: Boolean(store),
    form: form(),
    details: usable(row.details),
    // 'pending' is a store opened and waiting for approval; anything else
    // is a conversation still going on WhatsApp.
    signup: signup
      ? { state: signup.state === 'pending' ? 'waiting_approval' : 'in_progress', business_name: signup.business_name ?? null }
      : null,
  });
}

// The account a WhatsApp sign-up's code belongs to: its email, and the store it
// filled in on the web if that still stands. Null for a code nobody has, or one another number has already used.
export async function accountForCode(cfg, code, phone) {
  if (!code) return null;
  const row = await db(cfg).one('web_signup_codes', `code=eq.${code}&select=user_id,email,used_phone,details`);
  if (!row) return null;
  if (row.used_phone && row.used_phone !== phone) return null;
  if (!row.used_phone) {
    await db(cfg)
      .update(
        'web_signup_codes',
        `user_id=eq.${row.user_id}&used_phone=is.null`,
        { used_phone: phone, used_at: new Date().toISOString() },
        { returning: false }
      )
      .catch(() => {});
  }
  return { userId: row.user_id, email: row.email, details: usable(row.details) };
}
