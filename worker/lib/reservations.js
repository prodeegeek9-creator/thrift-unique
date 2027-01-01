import { db } from './supabase.js';
import { fetchTransaction } from './paystack.js';
import { byPaymentRef } from './orders.js';
import { settle } from '../routes/checkout.js';
import { settleCart, isCartRef } from './cartCheckout.js';
import { AMOUNT_MISMATCH } from './problems.js';

// One buyer at a time for each item (migration 0032).
//
// "Reservation" rather than "hold", which already means something else here:
// a chat the bot has stepped back from while the owner talks ("chats on
// hold", bot_conversations.paused_until). The columns keep the names they
// were created with (products.held_by_ref, held_by_buyer, held_until, and
// public_product()'s held_minutes); this is the code that reads them.
//
// A thrift item is usually the only one, and it can be bought from its page,
// from a payment link or in a WhatsApp cart. Every one of those routes takes
// a reservation here before it opens a Paystack page, so a second buyer is
// told a payment is in progress instead of being let pay for the same thing.
//
// Taking a reservation is one conditional UPDATE, so of two buyers pressing
// Pay at the same moment exactly one gets it: Postgres re-checks the WHERE of
// the second once the first commits, and it no longer matches.
//
// A reservation is never cleared by a timer. Paystack says nothing when a
// buyer closes its page, so a reservation simply lapses, and the next buyer to
// press Pay asks Paystack whether the last one paid after all before taking
// it over. A payment that lands after its reservation was taken over is still
// a payment: the order stays awaiting payment, and settle() finds the item
// gone.

export const RESERVATION_MINUTES = 15;

const iso = (d) => new Date(d).toISOString();

// Minutes left on a reservation, rounded up, or null when there is none.
export function reservedMinutes(product, now = new Date()) {
  if (!product?.held_until) return null;
  const ms = new Date(product.held_until).getTime() - new Date(now).getTime();
  return ms > 0 ? Math.max(1, Math.ceil(ms / 60_000)) : null;
}

// → { ok: true }                                  it's this payment's now
//   { sold: true }                                it has sold
//   { held: { minutes, mine, ref } }              somebody is paying for it;
//                                                 mine when it is this buyer
//   { busy: { title, minutes } }                  this buyer is already paying
//                                                 for something else here
//
// `ref` is the Paystack reference that will pay for it: an order's utp_… or a
// cart's utc_…. Taking a reservation this reference already has is a no-op.
export async function reserveItem(cfg, { productId, tenantId, ref, buyerId = null, now = new Date() }) {
  const t = new Date(now);

  // One payment at a time for each buyer, so nobody can reserve a rail of items
  // by pressing Pay on each and walking away.
  if (buyerId) {
    const other = await db(cfg).one(
      'products',
      `tenant_id=eq.${tenantId}&held_by_buyer=eq.${buyerId}&status=eq.active&held_until=gt.${iso(t)}` +
        `&id=neq.${productId}&held_by_ref=neq.${ref}&select=title,held_until`
    );
    if (other) return { busy: { title: other.title, minutes: reservedMinutes(other, t) } };
  }

  const hold = { held_by_ref: ref, held_by_buyer: buyerId, held_until: iso(t.getTime() + RESERVATION_MINUTES * 60_000) };
  const base = `id=eq.${productId}&tenant_id=eq.${tenantId}&status=eq.active`;

  if ((await db(cfg).update('products', `${base}&held_until=is.null`, hold)).length) return { ok: true };

  const current = await db(cfg).one(
    'products',
    `id=eq.${productId}&tenant_id=eq.${tenantId}&select=status,held_by_ref,held_by_buyer,held_until`
  );
  if (!current || current.status !== 'active') return { sold: true };
  if (current.held_by_ref === ref) return { ok: true };

  const minutes = reservedMinutes(current, t);
  if (minutes) return { held: heldView(current, minutes, buyerId) };

  // Lapsed. Before anyone else gets it: did that buyer pay after all?
  if (current.held_by_ref) {
    const outcome = await lastPayment(cfg, current.held_by_ref);
    // Paystack didn't answer. Refusing for a minute is better than guessing.
    if (outcome === 'unknown') return { held: heldView(current, 1, buyerId) };
    if (outcome === 'paid') return afterTheirPayment(cfg, { base, hold, productId, tenantId, buyerId, t });
  }

  // Taken over only if nobody else took it over first.
  const lapsed = current.held_by_ref ? `held_by_ref=eq.${current.held_by_ref}` : 'held_by_ref=is.null';
  if ((await db(cfg).update('products', `${base}&${lapsed}&held_until=lt.${iso(t)}`, hold)).length) {
    return { ok: true };
  }
  const now2 = await db(cfg).one(
    'products',
    `id=eq.${productId}&tenant_id=eq.${tenantId}&select=status,held_by_ref,held_by_buyer,held_until`
  );
  if (!now2 || now2.status !== 'active') return { sold: true };
  return { held: heldView(now2, reservedMinutes(now2, t) ?? 1, buyerId) };
}

// The last buyer had paid after all, and that payment has just been settled.
// With more than one in stock there may be another for this buyer; otherwise
// it has sold.
async function afterTheirPayment(cfg, { base, hold, productId, tenantId, buyerId, t }) {
  if ((await db(cfg).update('products', `${base}&held_until=is.null`, hold)).length) return { ok: true };
  const now = await db(cfg).one(
    'products',
    `id=eq.${productId}&tenant_id=eq.${tenantId}&select=status,held_by_ref,held_by_buyer,held_until`
  );
  const minutes = now?.status === 'active' ? reservedMinutes(now, t) : null;
  return minutes ? { held: heldView(now, minutes, buyerId) } : { sold: true };
}

function heldView(product, minutes, buyerId) {
  return { minutes, mine: Boolean(buyerId) && product.held_by_buyer === buyerId, ref: product.held_by_ref };
}

// Whether the payment behind a lapsed reservation went through. One that did is
// settled on the spot, which takes the item off sale for that buyer.
async function lastPayment(cfg, ref) {
  let verified;
  try {
    verified = await fetchTransaction(cfg.paystackKey, ref);
  } catch {
    return 'unknown';
  }
  // Paystack knowing nothing of it, or knowing it unpaid, is the same answer.
  if (verified?.status !== 'success') return 'unpaid';

  // A payment for the wrong amount is on the Money page and bought nothing,
  // so the item is free for the next buyer.
  const paid = { kobo: verified.amount, requestedKobo: verified.requested_amount };
  let r = null;
  if (isCartRef(ref)) {
    r = await settleCart(cfg, ref, paid);
  } else {
    const order = await byPaymentRef(cfg, ref);
    if (order) r = await settle(cfg, order, { ...paid, channel: null });
  }
  return r?.ignored === AMOUNT_MISMATCH ? 'unpaid' : 'paid';
}

// A payment that won't happen after all (Paystack refused to start it, or a
// cart was cancelled): its items go straight back on sale.
export async function releaseReservation(cfg, { tenantId, ref }) {
  if (!ref) return;
  await db(cfg).update(
    'products',
    `tenant_id=eq.${tenantId}&held_by_ref=eq.${ref}&status=eq.active`,
    NO_HOLD,
    { returning: false }
  );
}

const NO_HOLD = { held_by_ref: null, held_by_buyer: null, held_until: null };

// Each retry means another payment changed the listing in between, so running
// out takes this many landing on one item at the same moment.
const TAKE_ATTEMPTS = 10;

// One out of stock for a payment that has arrived. The listing comes off sale
// only when that was the last one.
//
// The last one is this payment's if its reservation is this payment's, or if
// nobody else is paying for it right now. With more in stock a payment always
// gets one, and somebody else's reservation is left alone: there is still one
// for them. False when there is none to give, which is a second payment for
// one item.
//
// The stock and the reservation are written only if they are still what was
// read, so two payments landing together can't both take the same one.
export async function markSold(cfg, { productId, tenantId, ref, now = new Date() }) {
  const item = `id=eq.${productId}&tenant_id=eq.${tenantId}`;
  for (let i = 0; i < TAKE_ATTEMPTS; i += 1) {
    const p = await db(cfg).one('products', `${item}&select=status,quantity_available,held_by_ref,held_until`);
    if (!p || p.status !== 'active') return false;

    const left = Math.max(0, p.quantity_available - 1);
    const theirs = p.held_by_ref !== ref && reservedMinutes(p, now) !== null;
    if (theirs && left === 0) return false;

    const patch = {
      quantity_available: left,
      ...(left === 0 ? { status: 'sold', sold_at: iso(now) } : {}),
      ...(theirs ? {} : NO_HOLD),
    };
    const asRead =
      `quantity_available=eq.${p.quantity_available}` +
      `&held_by_ref=${p.held_by_ref ? `eq.${p.held_by_ref}` : 'is.null'}`;
    if ((await db(cfg).update('products', `${item}&status=eq.active&${asRead}`, patch)).length) return true;
  }
  return false;
}

// One back in stock, for a refunded order that had taken one. A listing that
// had sold out goes back on sale; one the store has removed is left alone.
export async function putBack(cfg, { productId, tenantId }) {
  const item = `id=eq.${productId}&tenant_id=eq.${tenantId}`;
  for (let i = 0; i < TAKE_ATTEMPTS; i += 1) {
    const p = await db(cfg).one('products', `${item}&select=status,quantity_available`);
    if (!p || !['active', 'sold'].includes(p.status)) return false;
    const patch = {
      quantity_available: p.quantity_available + 1,
      ...(p.status === 'sold' ? { status: 'active', sold_at: null } : {}),
    };
    const asRead = `status=eq.${p.status}&quantity_available=eq.${p.quantity_available}`;
    if ((await db(cfg).update('products', `${item}&${asRead}`, patch)).length) return true;
  }
  return false;
}
