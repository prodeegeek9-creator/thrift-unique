import { config, require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { verify } from '../lib/sign.js';
import { linkIsFor } from '../lib/paylinks.js';
import { AMOUNT_MISMATCH, paidInFull, amountRefused } from '../lib/problems.js';
import { initializeTransaction, fetchTransaction } from '../lib/paystack.js';
import { koboToNaira, nairaToKobo } from '../lib/money.js';
import { markPaid, oweSeller, byPaymentRef } from '../lib/orders.js';
import { refundOrder, lateSaleBuyerMessage, lateSaleOwnerMessage } from '../lib/refunds.js';
import { normalizeNumber } from '../lib/phone.js';
import { chatId } from '../lib/waha.js';
import { formatNaira } from '../lib/bot.js';
import { confirmToken } from './confirm.js';
import { say } from './waha.js';
import { soldConsignorMessage } from '../lib/intake.js';
import { accountFor } from '../lib/consignorBank.js';
import { settleCart, cartView, isCartRef, cartRefOf } from '../lib/cartCheckout.js';
import { reserveItem, releaseReservation, markSold, reservedMinutes } from '../lib/reservations.js';
import { itemName, optionsOf, priceOfOption } from '../lib/stock.js';

// Buying on the platform.
//
//   GET  /api/checkout/enabled        whether online payment is set up at all
//   GET  /api/checkout/link/:token    a store's payment link, for its page
//   POST /api/checkout                start paying: creates the order, returns
//                                     Paystack's checkout page
//   GET  /api/checkout/:reference     the order, for the page the buyer lands
//                                     on after paying
//
// Every payment goes through the platform: that is what makes commission
// collectable and escrow possible. An order is created here, before any money
// moves, so the webhook that later confirms the payment has a decision to
// match rather than a payload to trust.

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export async function handleCheckout(request, env, path) {
  const rest = path.slice('/api/checkout'.length) || '/';
  const method = request.method;

  if (rest === '/enabled' && method === 'GET') {
    const cfg = config(env);
    return json({ enabled: Boolean(cfg.paystackKey && cfg.tokenSecret && cfg.supabaseUrl) });
  }

  const link = rest.match(/^\/link\/([A-Za-z0-9_.-]+)$/);
  if (link && method === 'GET') return readLink(env, link[1]);

  if (rest === '/' && method === 'POST') return start(request, env);

  const ref = rest.match(/^\/(utp_[A-Za-z0-9]{8,40})$/);
  if (ref && method === 'GET') return orderStatus(request, env, ref[1]);

  const cartRef = rest.match(/^\/(utc_[a-z0-9]{12,40})$/);
  if (cartRef && method === 'GET') return cartStatus(request, env, cartRef[1]);

  return json({ error: 'Not found' }, 404);
}

// ── PAYMENT LINKS ────────────────────────────────────────────────────────────

async function readLink(env, token) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey', 'tokenSecret');
  const claims = await verify(cfg.tokenSecret, token);
  if (!claims || claims.k !== 'pay') return json({ error: 'This payment link has expired or is not valid.' }, 410);

  const found = await buyable(cfg, { id: claims.p, variantId: claims.v ?? null });
  // Sold is an answer the link's page shows, not an error: "Paid".
  if (found.sold) return json({ error: 'This item has been paid for.', sold: true }, 409);
  if (found.error) return json({ error: found.error }, found.status);
  // Whose it is, by the last four digits of their number, so the right buyer
  // can see it's theirs and anybody else that it isn't.
  return json({ ...publicView(found), price: claims.a, buyer_last4: claims.l ?? null });
}

// ── STARTING A PAYMENT ───────────────────────────────────────────────────────

async function start(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  if (!cfg.paystackKey || !cfg.tokenSecret) {
    return json({ error: "Online payment isn't set up yet. Message the store on WhatsApp to buy." }, 503);
  }
  cfg.publicOrigin = originOf(request, cfg);

  const body = await request.json().catch(() => ({}));

  // Which item, and at what price: the listed price for a product page, or
  // the agreed price a payment link carries.
  let price;
  let found;
  let claims = null;
  let source = 'direct';
  if (body.token) {
    claims = await verify(cfg.tokenSecret, String(body.token));
    if (!claims || claims.k !== 'pay') return json({ error: 'This payment link has expired or is not valid.' }, 410);
    found = await buyable(cfg, { id: claims.p, variantId: claims.v ?? null });
    price = Number(claims.a);
    source = 'whatsapp';
  } else {
    found = await buyable(cfg, { code: String(body.code ?? ''), number: body.variant ?? null });
    price = found.product ? priceOfOption(found.product, found.option) : null;
  }
  if (found.error) return json({ error: found.error }, found.status);
  const { product, tenant, option } = found;

  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  const phone = normalizeNumber(body.phone);
  const address = String(body.address ?? '').trim().replace(/\s+/g, ' ');
  const note = String(body.note ?? '').trim().slice(0, 300) || null;
  const email = String(body.email ?? '').trim().toLowerCase();

  if (name.length < 2 || name.length > 80) return json({ error: 'Enter your name.' }, 400);
  if (!phone) return json({ error: 'Enter a WhatsApp number we can reach you on, e.g. 08031234567.' }, 400);
  if (address.length < 5 || address.length > 300) return json({ error: 'Enter the delivery address.' }, 400);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "That email doesn't look right." }, 400);
  if (!Number.isFinite(price) || price <= 0) return json({ error: 'This item has no price.' }, 409);

  // A payment link is for the buyer the store agreed the price with
  // (lib/paylinks.js). Checked before anything is held, so a forwarded link
  // can't keep the item from the person it was made for.
  if (claims && !(await linkIsFor(cfg, claims, phone))) {
    return json({
      error: `This payment link was made for another buyer${claims.l ? ` (the number ending ${claims.l})` : ''}. Message the store if you'd like to buy this.`,
      other_buyer: true,
    }, 403);
  }

  const buyer = await db(cfg).insert(
    'buyers',
    { tenant_id: tenant.id, phone, name },
    { onConflict: 'tenant_id,phone', merge: true }
  );
  if (!buyer?.id) throw new Error('buyer upsert returned no row');

  const reference = `utp_${random(20, 'abcdefghijkmnpqrstuvwxyz23456789')}`;

  // The item, for this buyer alone, before an order or a Paystack page exists
  // (lib/reservations.js). A buyer coming back to an item they are already paying
  // for goes back to the same Paystack page rather than opening a second.
  const hold = await reserveItem(cfg, { productId: product.id, tenantId: tenant.id, ref: reference, buyerId: buyer.id });
  if (hold.held?.mine) {
    const open = await byPaymentRef(cfg, hold.held.ref);
    if (open?.status === 'awaiting_payment' && open.checkout_url && (open.variant_id ?? null) === (option?.id ?? null)) {
      return json({ ok: true, url: open.checkout_url, reference: open.payment_ref, order_code: open.order_code, resumed: true });
    }
  }
  if (!hold.ok) return holdRefused(hold);

  let order = null;
  for (let i = 0; i < 4 && !order; i += 1) {
    order = await db(cfg).insert(
      'orders',
      {
        tenant_id: tenant.id,
        order_code: `VW-${random(6)}`,
        product_id: product.id,
        ...(option ? { variant_id: option.id, variant_name: option.name } : {}),
        buyer_id: buyer.id,
        quantity: 1,
        amount: price,
        commission: 0,
        status: 'awaiting_payment',
        escrow_status: 'none',
        payment_ref: reference,
        source_channel: source,
        delivery_address: address,
        buyer_note: note,
      },
      // A clashing order code (1 in a billion) is retried with another.
      { onConflict: 'order_code' }
    );
  }
  if (!order) {
    await releaseReservation(cfg, { tenantId: tenant.id, ref: reference }).catch(() => {});
    throw new Error('could not allocate an order code');
  }

  let checkout;
  try {
    checkout = await initializeTransaction(cfg.paystackKey, {
      // Paystack insists on an email. Most buyers here have only a phone, so
      // one is made up from it when none is given: Paystack's receipt simply
      // goes nowhere, and ours goes to WhatsApp.
      email: email || `buyer-${phone}@${new URL(cfg.publicOrigin ?? 'https://example.com').hostname}`,
      amountKobo: nairaToKobo(price),
      reference,
      callbackUrl: `${cfg.publicOrigin ?? ''}/order/${reference}`,
      metadata: {
        order_code: order.order_code,
        tenant: tenant.slug,
        product: product.public_code,
        source_channel: source,
      },
    });
  } catch (err) {
    console.error('checkout: paystack initialize failed:', err?.message ?? err);
    await db(cfg)
      .update('orders', `id=eq.${order.id}&status=eq.awaiting_payment`, { status: 'cancelled' }, { returning: false })
      .catch(() => {});
    await releaseReservation(cfg, { tenantId: tenant.id, ref: reference }).catch(() => {});
    return json({ error: "Couldn't start the payment. Try again in a minute." }, 502);
  }

  await db(cfg)
    .update('orders', `id=eq.${order.id}`, { checkout_url: checkout.authorization_url }, { returning: false })
    .catch((err) => console.error('checkout: could not keep the checkout url:', err?.message ?? err));

  return json({ ok: true, url: checkout.authorization_url, reference, order_code: order.order_code });
}

// Why this buyer can't pay for this item right now, in words for the page.
function holdRefused(hold) {
  if (hold.sold) return json({ error: 'Sorry, this item has sold.', sold: true }, 409);
  if (hold.busy) {
    return json({
      error: `You're already paying for ${hold.busy.title}. Finish that payment first, or try again in about ${minutes(hold.busy.minutes)}.`,
      busy: true,
    }, 409);
  }
  const m = hold.held.minutes;
  return json({
    error: hold.held.mine
      ? `You already have a payment open for this item. Finish it, or try again in about ${minutes(m)}.`
      : `Someone else is paying for this item right now. If their payment doesn't go through, it'll be available again in about ${minutes(m)}.`,
    held: true,
    held_minutes: m,
  }, 409);
}

const minutes = (n) => `${n} minute${n === 1 ? '' : 's'}`;

// The item, if it can be bought right now: live, in a live store, not sold.
//
// A listing with options needs one: by its number from a page, or by the id a
// payment link was made for.
async function buyable(cfg, { id, code, number = null, variantId = null }) {
  const filter = id ? `id=eq.${id}` : `public_code=eq.${encodeURIComponent(code.toUpperCase())}`;
  const product = await db(cfg).one(
    'products',
    `${filter}&select=id,tenant_id,public_code,title,price,condition,images,status,held_until,variant_label`
  );
  if (!product) return { error: 'That item no longer exists.', status: 404 };
  if (product.status !== 'active') return { error: 'Sorry, this item has sold.', status: 409, sold: true };

  const tenant = await db(cfg).one(
    'tenants',
    `id=eq.${product.tenant_id}&select=id,slug,name,status,whatsapp_number,waha_session,waha_status,billing_status`
  );
  if (!tenant || tenant.status !== 'active' || tenant.billing_status === 'paused') {
    return { error: "This store isn't taking orders right now.", status: 409 };
  }

  const options = product.variant_label || variantId ? await optionsOf(cfg, product.id) : [];
  if (!options.length && !variantId) return { product, tenant, option: null };
  const option = options.find((o) => (variantId ? o.id === variantId : o.number === Number(number)));
  if (!option && variantId) return { error: 'This option is no longer for sale. Ask the store for a new link.', status: 409 };
  if (!option) return { error: `Choose the ${product.variant_label.toLowerCase()} you want first.`, status: 400 };
  if (option.quantity < 1) return { error: `Sorry, ${option.name} has sold out.`, status: 409 };
  return { product, tenant, option };
}

function publicView({ product, tenant, option }) {
  return {
    public_code: product.public_code,
    title: itemName(product.title, { variant_name: option?.name }),
    price: priceOfOption(product, option),
    condition: product.condition,
    images: product.images ?? [],
    // Minutes left while somebody else is paying for it, else null.
    held_minutes: reservedMinutes(product),
    store: { name: tenant.name, slug: tenant.slug, whatsapp: tenant.whatsapp_number },
  };
}

// ── AFTER PAYING ─────────────────────────────────────────────────────────────

// The page Paystack returns the buyer to. If the webhook has not landed yet,
// Paystack is asked directly, so a buyer is not left looking at "waiting"
// because a webhook is slow; settle() makes the two paths meet exactly once.
async function orderStatus(request, env, reference) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin = originOf(request, cfg);

  let order = await byPaymentRef(cfg, reference);
  if (!order) return json({ error: 'No such order.' }, 404);

  if (order.status === 'awaiting_payment' && cfg.paystackKey) {
    const verified = await fetchTransaction(cfg.paystackKey, reference).catch(() => null);
    if (verified?.status === 'success') {
      const settled = await settle(cfg, order, { kobo: verified.amount, requestedKobo: verified.requested_amount, channel: null });
      order = settled.order ?? order;
    }
  }

  const [product, tenant] = await Promise.all([
    db(cfg).one('products', `id=eq.${order.product_id}&select=title,images,public_code`),
    db(cfg).one('tenants', `id=eq.${order.tenant_id}&select=name,slug,whatsapp_number`),
  ]);

  return json({
    order_code: order.order_code,
    status: order.status,
    escrow: order.escrow_status === 'held',
    amount: Number(order.amount),
    product: product ? { ...product, title: itemName(product.title, order) } : null,
    store: tenant ? { name: tenant.name, slug: tenant.slug, whatsapp: tenant.whatsapp_number } : null,
  });
}

// The same page for a WhatsApp cart: /order/<cart ref>.
async function cartStatus(request, env, ref) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin = originOf(request, cfg);
  let view = await cartView(cfg, ref);
  if (!view) return json({ error: 'No such order.' }, 404);
  if (view.status !== 'paid' && cfg.paystackKey && isCartRef(ref)) {
    const verified = await fetchTransaction(cfg.paystackKey, ref).catch(() => null);
    if (verified?.status === 'success') {
      await settleCart(cfg, ref, { kobo: verified.amount, requestedKobo: verified.requested_amount });
      view = await cartView(cfg, ref);
    }
  }
  return json(view);
}

// A payment Paystack says succeeded, applied to its order: mark it paid, take
// the item off sale, owe the seller, and tell both sides. In that order: the
// store is owed nothing until the item is known to be this buyer's. If it had
// already sold to somebody else, the payment is refunded in full instead
// (lateSale) and the store is not paid for it.
// Shared by the webhook and the return page; markPaid only matches an order
// still awaiting payment, so whichever arrives second does nothing.
// notify: false leaves the WhatsApp messages to the caller (a cart sends one
// for all its items, see lib/cartCheckout.js); the item still comes off sale
// and a consignor is still told.
//
// Only for the order's price. A payment for any other amount is not turned
// into a sale: it is recorded on the Money page (lib/problems.js) and the
// order is left awaiting payment, with nothing owed to anybody.
export async function settle(cfg, order, { kobo, requestedKobo = null, channel, notify = true }) {
  try {
    koboToNaira(kobo);
  } catch (err) {
    console.error('paystack: bad amount', kobo, err.message);
    return { order, replayed: true, ignored: 'bad amount' };
  }
  const expectedKobo = nairaToKobo(order.amount);
  if (!paidInFull(expectedKobo, { kobo, requestedKobo })) {
    await amountRefused(cfg, { reference: order.payment_ref, kobo, expectedKobo, what: `order ${order.order_code}` });
    return { order, replayed: true, ignored: AMOUNT_MISMATCH };
  }
  const amountNaira = Number(order.amount);

  const tenant = await db(cfg).one(
    'tenants',
    `id=eq.${order.tenant_id}&select=id,slug,name,commission_pct,whatsapp_number,waha_session,waha_status`
  );
  if (!tenant) {
    console.error('paystack: order has no tenant', order.id);
    return { order, replayed: true, ignored: 'no tenant' };
  }

  // Recorded first, owing nobody yet. markPaid matches only an order still
  // awaiting payment, so of the webhook and the return page arriving together
  // exactly one goes on past here.
  const result = await markPaid(cfg, order, tenant, {
    amountNaira,
    reference: order.payment_ref,
    channel: channel ?? order.source_channel,
    owe: false,
  });
  if (result.replayed) return result;

  // One out of stock for this payment, and off sale if that was the last. The
  // last is its if it holds it, or if nobody else is paying for it
  // (lib/reservations.js). A cart's orders hold their items
  // under the cart's reference.
  const won = await markSold(cfg, {
    productId: order.product_id,
    tenantId: tenant.id,
    ref: cartRefOf(order.payment_ref) ?? order.payment_ref,
    orderId: order.id,
    variantId: order.variant_id ?? null,
  });
  if (!won) {
    const lost = await lateSale(cfg, result.order, tenant, { notify });
    return { ...result, doubleSale: true, title: lost.title, refundFailed: lost.failed };
  }

  await oweSeller(cfg, result.order);
  const after = await afterPayment(cfg, result.order, tenant, { notify }).catch((err) => {
    // The money is recorded; a failed notice is not worth failing the webhook.
    console.error('after-payment notices failed:', err?.message ?? err);
    return null;
  });
  return { ...result, doubleSale: false, title: after?.title ?? null };
}

// A payment for an item that had already gone to somebody else: a Paystack
// page left open past its hold (lib/reservations.js), paid after the item was sold.
// Nobody is credited: no payout, no commission, and the buyer gets all of it
// back, Vendwyze carrying Paystack's fee (lib/refunds.js, via 'auto'). A
// refund Paystack refuses is left failed for the operator to retry, and the
// buyer is told Vendwyze will refund them.
async function lateSale(cfg, order, tenant, { notify = true } = {}) {
  await db(cfg)
    .update('orders', `id=eq.${order.id}&tenant_id=eq.${tenant.id}`, { commission: 0 }, { returning: false })
    .catch(() => {});

  let failed = false;
  try {
    const refund = await refundOrder(cfg, { ...order, commission: 0 }, {
      reason: 'Sold to someone else just before your payment went through',
      via: 'auto',
      tenant,
      notify: false,
    });
    failed = refund?.status === 'failed';
  } catch (err) {
    console.error('late sale: refund not started for', order.order_code, err?.message ?? err);
    failed = true;
  }

  const [product, buyer] = await Promise.all([
    db(cfg).one('products', `id=eq.${order.product_id}&select=title`),
    db(cfg).one('buyers', `id=eq.${order.buyer_id}&select=phone`),
  ]);
  const title = itemName(product?.title ?? 'your item', order);

  if (notify) {
    const own = tenant.waha_session && tenant.waha_status === 'WORKING' ? { session: tenant.waha_session } : {};
    const toBuyer = chatId(buyer?.phone);
    const toOwner = chatId(tenant.whatsapp_number);
    await Promise.all([
      toBuyer
        ? say(cfg, tenant, toBuyer, lateSaleBuyerMessage({ store: tenant.name, title, amount: order.amount, failed }), own)
        : null,
      toOwner ? say(cfg, tenant, toOwner, lateSaleOwnerMessage({ title, code: order.order_code, amount: order.amount })) : null,
    ]).catch((err) => console.error('late sale notices failed:', err?.message ?? err));
  }
  return { title, failed };
}

async function afterPayment(cfg, order, tenant, { notify = true } = {}) {
  const [product, buyer, account] = await Promise.all([
    db(cfg).one('products', `id=eq.${order.product_id}&select=title,public_code`),
    db(cfg).one('buyers', `id=eq.${order.buyer_id}&select=name,phone`),
    db(cfg).one('payout_accounts', `tenant_id=eq.${tenant.id}&select=bank_name,account_last4`),
  ]);
  const title = itemName(product?.title ?? 'your item', order);
  const amount = formatNaira(order.amount);
  const escrow = order.escrow_status === 'held';

  // The store, on the platform number, where the owner already talks to us.
  const owner = notify ? chatId(tenant.whatsapp_number) : null;
  if (owner) {
    const lines = [
      `💰 *New order ${order.order_code}* — paid`,
      '',
      `*${title}* · ${amount}`,
      `Buyer: ${buyer?.name ?? 'Unknown'}${buyer?.phone ? ` (+${buyer.phone})` : ''}`,
      `Deliver to: ${order.delivery_address ?? 'not given'}`,
    ];
    if (order.buyer_note) lines.push(`Note: ${order.buyer_note}`);
    lines.push(
      '',
      escrow
        ? "The payment is held until the buyer confirms it arrived, then it's released to you."
        : account
          ? `Your payout is on its way to your ${account.bank_name} account ending ${account.account_last4}.`
          : `Add your bank account under Payouts in your dashboard to receive it: ${cfg.publicOrigin ?? ''}/dashboard/payouts`
    );
    await say(cfg, tenant, owner, lines.join('\n'));
  }

  // The consignor, if a person brought the store this item: it sold, and the
  // store owes them their asking price. From the store's own number, where
  // they offered it.
  const brought = await db(cfg).one(
    'submissions',
    `product_id=eq.${order.product_id}&tenant_id=eq.${tenant.id}&select=seller_chat_id,title,asking_price,owed_amount`
  );
  if (brought?.seller_chat_id && tenant.waha_session && tenant.waha_status === 'WORKING') {
    await say(
      cfg,
      tenant,
      brought.seller_chat_id,
      soldConsignorMessage({
        store: tenant.name,
        title: brought.title,
        owed: brought.owed_amount ?? brought.asking_price,
        needsBank: !(await accountFor(cfg, tenant.id, brought.seller_chat_id).catch(() => true)),
      }),
      { session: tenant.waha_session }
    );
  }

  // The buyer, from the store's own number when it is linked — that is who
  // they bought from — or the platform's.
  const to = notify ? chatId(buyer?.phone) : null;
  if (to) {
    const lines = [
      `✅ Payment received — thank you${buyer?.name ? `, ${buyer.name.split(' ')[0]}` : ''}!`,
      '',
      `*${title}* from ${tenant.name}`,
      `${amount} · Order ${order.order_code}`,
      '',
      `${tenant.name} will contact you about delivery.`,
    ];
    if (escrow && cfg.tokenSecret) {
      const token = await confirmToken(cfg, order);
      lines.push(
        '',
        'Your payment is protected: the store is only paid once you confirm the item arrived. When it does, tap here:',
        `${cfg.publicOrigin ?? ''}/confirm/${token}`
      );
    }
    const own = tenant.waha_session && tenant.waha_status === 'WORKING' ? { session: tenant.waha_session } : {};
    await say(cfg, tenant, to, lines.join('\n'), own);
  }

  return { title };
}

function random(length, alphabet = CODE_ALPHABET) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}
