import { require_, originOf } from '../lib/env.js';
import { COLUMNS } from '../lib/columns.js';
import { approveStore } from '../lib/provision.js';
import { approvedMessage } from '../lib/bot.js';
import { sendText, getSession, phoneFromChatId } from '../lib/waha.js';
import { loadPlans, planOf } from '../lib/plans.js';
import { entitlements } from '../lib/limits.js';
import { normalizeNumber } from '../lib/phone.js';
import { sendPayout, MAX_ATTEMPTS } from '../lib/transfers.js';
import { startTrial, ensureInvoice, settleInvoice, priceFor } from '../lib/billing.js';
import { ownerSay } from './billing.js';
import { db, SupabaseError } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireOperator, refuse, audit, NotOperator } from '../lib/operator.js';
import { reconcile } from '../lib/reconcile.js';
import { releaseEscrow } from '../lib/orders.js';
import { split } from '../lib/money.js';
import {
  listPlans, savePlan, saveAddon, storeEntitlements, setStoreAddon, setStoreLimit, listTemplates, saveTemplate, listJobs, retryJob,
} from './adminCore.js';
import { addNumber, linkNumber, numberStatus, removeNumber, saveWhatsappSettings, useNumber, whatsappOverview } from './adminWhatsapp.js';
import { describe } from './healthCheck.js';
import { listTeam, addToTeam, changeTeam, teamLink } from './adminTeam.js';
import { aiLog, botLog } from './adminLogs.js';
import { adoptPetSite, petSiteState, releasePetSite } from '../lib/petSite.js';
import { generateInvite } from '../lib/accounts.js';
import { refundOrder, refundPreview, retryRefund, RefundError } from '../lib/refunds.js';

// The platform-operator console's API.
//
// Everything here reads across tenants, which nothing else in the system may
// do. The privilege comes from requireOperator() and nowhere else, and every
// route that changes something writes an audit row.

export async function handleAdmin(request, env, path) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const method = request.method;

  // Owner level for anything that moves money or changes what a tenant pays.
  const needsOwner =
    method === 'POST' && !/\/disputes\/[^/]+\/resolve$/.test(path);

  let op;
  try {
    op = await requireOperator(request, cfg, { level: needsOwner ? 'owner' : 'support' });
  } catch (err) {
    if (err instanceof NotOperator) return refuse(err);
    throw err;
  }

  const rest = path.slice('/api/admin'.length) || '/';

  if (rest === '/me' && method === 'GET') {
    return json({ level: op.level, email: op.email, user_id: op.userId });
  }

  if (rest === '/team' && method === 'GET') return listTeam(cfg, op);
  if (rest === '/team' && method === 'POST') {
    cfg.publicOrigin = originOf(request, cfg);
    return addToTeam(request, cfg, op);
  }
  const teamMember = rest.match(/^\/team\/([0-9a-f-]{36})$/i);
  if (teamMember && method === 'POST') return changeTeam(request, cfg, op, teamMember[1]);
  const teamLinkFor = rest.match(/^\/team\/([0-9a-f-]{36})\/link$/i);
  if (teamLinkFor && method === 'POST') {
    cfg.publicOrigin = originOf(request, cfg);
    return teamLink(cfg, op, teamLinkFor[1]);
  }

  if (rest === '/overview' && method === 'GET') return overview(cfg, request);
  if (rest === '/tenants' && method === 'GET') return listTenants(cfg);
  if (rest === '/escrow' && method === 'GET') return releaseQueue(cfg);
  if (rest === '/disputes' && method === 'GET') return listDisputes(cfg);
  if (rest === '/audit' && method === 'GET') return listAudit(cfg);
  if (rest === '/ai' && method === 'GET') return aiLog(cfg, new URL(request.url));
  if (rest === '/bot' && method === 'GET') return botLog(cfg, new URL(request.url));

  // What the platform sells and how listings are shaped (routes/adminCore.js).
  if (rest === '/plans' && method === 'GET') return listPlans(cfg);
  if (rest === '/plans' && method === 'POST') return savePlan(request, cfg, op);
  if (rest === '/addons' && method === 'POST') return saveAddon(request, cfg, op);
  if (rest === '/templates' && method === 'GET') return listTemplates(cfg);
  if (rest === '/templates' && method === 'POST') return saveTemplate(request, cfg, op);
  // Vendwyze's own WhatsApp numbers (routes/adminWhatsapp.js).
  if (rest === '/whatsapp' && method === 'GET') return whatsappOverview(cfg);
  if (rest === '/whatsapp/settings' && method === 'POST') return saveWhatsappSettings(request, cfg, op);
  if (rest === '/whatsapp/numbers' && method === 'POST') return addNumber(request, cfg, op);
  const numbered = rest.match(/^\/whatsapp\/numbers\/([a-z0-9_-]{2,51})(?:\/(link|use|remove))?$/);
  if (numbered) {
    cfg.publicOrigin = originOf(request, cfg);
    if (!numbered[2] && method === 'GET') return numberStatus(cfg, op, numbered[1]);
    if (numbered[2] === 'link' && method === 'POST') return linkNumber(cfg, op, numbered[1]);
    if (numbered[2] === 'use' && method === 'POST') return useNumber(cfg, op, numbered[1]);
    if (numbered[2] === 'remove' && method === 'POST') return removeNumber(cfg, op, numbered[1]);
  }

  if (rest === '/jobs' && method === 'GET') return listJobs(cfg);
  const job = rest.match(/^\/jobs\/([0-9a-f-]{36})\/retry$/i);
  if (job && method === 'POST') return retryJob(request, cfg, op, job[1]);
  const store = rest.match(/^\/tenants\/([0-9a-f-]{36})\/(entitlements|addon|limit)$/i);
  if (store && store[2] === 'entitlements' && method === 'GET') return storeEntitlements(cfg, store[1]);
  if (store && store[2] === 'addon' && method === 'POST') return setStoreAddon(request, cfg, op, store[1]);
  if (store && store[2] === 'limit' && method === 'POST') return setStoreLimit(request, cfg, op, store[1]);

  const tenantDetail = rest.match(/^\/tenants\/([0-9a-f-]{36})$/i);
  if (tenantDetail && method === 'GET') return tenantView(cfg, tenantDetail[1]);

  const flag = rest.match(/^\/tenants\/([0-9a-f-]{36})\/flags$/i);
  if (flag && method === 'POST') return setFlag(request, cfg, op, flag[1]);

  const status = rest.match(/^\/tenants\/([0-9a-f-]{36})\/status$/i);
  if (status && method === 'POST') return setStatus(request, cfg, op, status[1]);

  const plan = rest.match(/^\/tenants\/([0-9a-f-]{36})\/plan$/i);
  if (plan && method === 'POST') return setPlan(request, cfg, op, plan[1]);

  const details = rest.match(/^\/tenants\/([0-9a-f-]{36})\/details$/i);
  if (details && method === 'POST') return setDetails(request, cfg, op, details[1]);

  const recorded = rest.match(/^\/tenants\/([0-9a-f-]{36})\/billing\/record$/i);
  if (recorded && method === 'POST') return recordPlanPayment(request, cfg, op, recorded[1]);

  const memberLink = rest.match(/^\/tenants\/([0-9a-f-]{36})\/members\/([0-9a-f-]{36})\/link$/i);
  if (memberLink && method === 'POST') {
    cfg.publicOrigin = originOf(request, cfg);
    return storeMemberLink(cfg, op, memberLink[1], memberLink[2]);
  }

  const petSite = rest.match(/^\/tenants\/([0-9a-f-]{36})\/pet-site$/i);
  if (petSite && method === 'POST') return setPetSite(request, cfg, op, petSite[1]);

  const paused = rest.match(/^\/tenants\/([0-9a-f-]{36})\/payouts-paused$/i);
  if (paused && method === 'POST') return setPayoutsPaused(request, cfg, op, paused[1]);

  const retry = rest.match(/^\/payouts\/([0-9a-f-]{36})\/retry$/i);
  if (retry && method === 'POST') return retryPayout(cfg, op, retry[1]);

  const release = rest.match(/^\/escrow\/([0-9a-f-]{36})\/release$/i);
  if (release && method === 'POST') return forceRelease(request, cfg, op, release[1]);

  if (rest === '/money' && method === 'GET') return moneyProblems(cfg);
  if (rest === '/reconcile' && method === 'POST') return reconcileNow(cfg, op);
  const problem = rest.match(/^\/problems\/([0-9a-f-]{36})\/resolve$/i);
  if (problem && method === 'POST') return resolveProblem(request, cfg, op, problem[1]);

  if (rest === '/refunds' && method === 'GET') return listRefunds(cfg);
  const refundRetry = rest.match(/^\/refunds\/([0-9a-f-]{36})\/retry$/i);
  if (refundRetry && method === 'POST') return retryRefundRoute(cfg, op, refundRetry[1]);
  const orderRefund = rest.match(/^\/orders\/([0-9a-f-]{36})\/refund$/i);
  if (orderRefund && method === 'POST') return refundFromConsole(request, cfg, op, orderRefund[1]);

  const resolve = rest.match(/^\/disputes\/([0-9a-f-]{36})\/resolve$/i);
  if (resolve && method === 'POST') return resolveDispute(request, cfg, op, resolve[1]);

  return json({ error: 'Not found' }, 404);
}

// ── READS ────────────────────────────────────────────────────────────────────

async function overview(cfg, request) {
  const [tenants, orders, held, disputes, platform, owed, problems, refundsFailed] = await Promise.all([
    db(cfg).select('tenants', 'select=id,tier,status,waha_session,waha_status,billing_status'),
    db(cfg).select('orders', 'status=in.(paid,completed)&select=amount,commission'),
    db(cfg).select('orders', 'escrow_status=eq.held&select=amount,confirm_deadline'),
    db(cfg).select('disputes', 'status=in.(open,under_review)&select=id'),
    platformHealth(cfg, request),
    db(cfg).select('payouts', 'status=in.(pending,sending)&select=amount,status,failure_reason,attempts,sent_at'),
    db(cfg).select('payment_problems', 'resolved_at=is.null&select=kind'),
    db(cfg).select('refunds', 'status=eq.failed&select=id'),
  ]);
  // Stores' own numbers are on the WhatsApp page; here, what stops everybody.
  const down = await db(cfg)
    .select('service_health', 'ok=eq.false&tenant_id=is.null&select=key')
    .catch(() => []);
  const lastRun = await db(cfg).one('reconciliation_runs', 'select=ran_at,error&order=ran_at.desc').catch(() => null);

  const gross = sum(orders, (o) => Number(o.amount));
  const now = Date.now();

  return json({
    tenants: {
      total: tenants.length,
      active: tenants.filter((t) => t.status === 'active').length,
      awaiting: tenants.filter((t) => t.status === 'onboarding').length,
      pastDue: tenants.filter((t) => t.status === 'active' && t.billing_status === 'past_due').length,
      paused: tenants.filter((t) => t.status === 'active' && t.billing_status === 'paused').length,
      byTier: countBy(tenants, (t) => t.tier),
    },
    gmv: gross,
    // The platform's own revenue: the sum of what was actually charged, not a
    // rate applied to the total. Commission is per tenant and negotiable, so
    // the two are not the same number.
    //
    // Settled only. An order still in escrow has not earned anybody anything
    // yet — that hold can still be refunded to the buyer, and counting it here
    // would make the platform's revenue go *down* when a dispute is resolved,
    // which is a number nobody can reconcile against a bank statement.
    commission: sum(orders, (o) => Number(o.commission)),
    orders: orders.length,
    escrow: {
      held: held.length,
      amount: sum(held, (o) => Number(o.amount)),
      // What the platform stands to earn once these holds release. Reported
      // separately rather than folded into `commission` so the two questions —
      // what have we earned, what is still contingent — have separate answers.
      commissionPending: sum(held, (o) => Number(o.commission)),
      // Holds already past their deadline. A number above zero here means the
      // sweep is not running, which is otherwise completely silent.
      overdue: held.filter((o) => o.confirm_deadline && new Date(o.confirm_deadline) < now).length,
    },
    openDisputes: disputes.length,
    platform,
    down: down.map((d) => describe(d.key)),
    // Money the platform owes stores and has not yet got to them. `stuck` is
    // the number to act on: Paystack refused, or it ran out of attempts.
    payouts: {
      owed: owed.length,
      amount: sum(owed, (p) => Number(p.amount)),
      stuck: owed.filter(stuckPayout).length,
    },

    // Money that arrived or was due and did not get where it should (the
    // console's Money page): a payment nobody can match or apply, a refund
    // Paystack refused, calls to the Paystack webhook it did not sign.
    money: {
      unmatched: problems.filter((p) => PAYMENT_KINDS.includes(p.kind)).length,
      transfers: problems.filter((p) => TRANSFER_KINDS.includes(p.kind)).length,
      refundsFailed: refundsFailed.length,
      badSignatureDays: problems.filter((p) => p.kind === 'bad_signature').length,
      // When the books were last checked against Paystack. Older than a day
      // and a bit means the daily check has stopped running.
      lastCheckAt: lastRun?.ran_at ?? null,
      lastCheckFailed: Boolean(lastRun?.error),
    },

    // WhatsApp, across the platform.
    //
    // `broken` is the number that matters and the reason this is counted at
    // all: a seller whose phone was unlinked from WhatsApp's own Linked
    // Devices list still has a session and reaches nobody, and nothing else
    // in the system notices. They will not report it as an outage — they will
    // report that sales went quiet, weeks later.
    whatsapp: {
      linked: tenants.filter((t) => t.waha_session).length,
      working: tenants.filter((t) => t.waha_status === 'WORKING').length,
      broken: tenants.filter(
        (t) => t.waha_session && !['WORKING', 'STARTING', 'SCAN_QR_CODE'].includes(t.waha_status)
      ).length,
    },
  });
}

// The platform number, which every store signs up and lists through. Two
// views of it, because either can be wrong while the other looks fine:
//
//   what WAHA says    the session's state, the number it is logged in as,
//                     and where it sends messages
//   what we saw       when a webhook last actually reached this Worker
//
// WAHA can say WORKING while every message it sends is turned away before
// the Worker runs; only the second view shows that.
async function platformHealth(cfg, request) {
  const session = cfg.wahaSession || null;
  const out = {
    session,
    configured: Boolean(cfg.wahaUrl && session),
    status: null,
    number: null,
    name: null,
    webhooks: [],
    expectedWebhook: null,
    webhookOk: null,
    lastEventAt: null,
    lastMessageAt: null,
    error: null,
  };
  if (!out.configured) return out;

  const origin = originOf(request, cfg);
  out.expectedWebhook = origin ? `${origin}/api/waha/webhook` : null;

  const [live, activity] = await Promise.all([
    withTimeout(getSession(cfg, session), 5000).catch((err) => ({ error: err?.message ?? 'unreachable' })),
    db(cfg).one('webhook_activity', `session=eq.${encodeURIComponent(session)}&select=${COLUMNS.webhook_activity}`).catch(() => null),
  ]);

  if (live?.error) {
    out.status = 'UNREACHABLE';
    out.error = String(live.error).slice(0, 200);
  } else if (!live) {
    out.status = 'MISSING';
  } else {
    out.status = live.status ?? null;
    out.number = phoneFromChatId(live.me?.id) ?? null;
    out.name = live.me?.pushName ?? null;
    out.webhooks = (live.config?.webhooks ?? []).map((w) => w.url).filter(Boolean);
    out.webhookOk = out.expectedWebhook ? out.webhooks.includes(out.expectedWebhook) : null;
  }

  out.lastEventAt = activity?.last_event_at ?? null;
  out.lastMessageAt = activity?.last_message_at ?? null;
  return out;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms)),
  ]);
}

async function listTenants(cfg) {
  const tenants = await db(cfg).select(
    'tenants',
    'select=id,slug,name,tier,status,commission_pct,whatsapp_number,waha_session,' +
      'waha_status,store_type,category,billing_status,paid_until,plan_price,created_at' +
      '&order=created_at.desc&limit=200'
  );

  // Order counts per tenant, in one query rather than one per row.
  const orders = await db(cfg).select('orders', 'select=tenant_id,amount,status&limit=10000');
  const byTenant = {};
  for (const o of orders) {
    const t = (byTenant[o.tenant_id] ||= { orders: 0, gmv: 0 });
    t.orders += 1;
    if (o.status === 'paid' || o.status === 'completed') t.gmv += Number(o.amount) || 0;
  }

  return json(
    tenants.map((t) => ({ ...t, stats: byTenant[t.id] ?? { orders: 0, gmv: 0 } }))
  );
}

async function tenantView(cfg, tenantId) {
  const [tenant, flags, members, orders, products, submissions, payoutAccount, payouts, planInvoices, entitled] = await Promise.all([
    db(cfg).one('tenants', `id=eq.${tenantId}&select=${COLUMNS.tenant}`),
    db(cfg).select('tenant_features', `tenant_id=eq.${tenantId}&select=flag,enabled,source&order=flag.asc`),
    db(cfg).select(
      'tenant_members',
      `tenant_id=eq.${tenantId}&select=user_id,role,email,display_name,accepted_at,created_at`
    ),
    db(cfg).select('orders', `tenant_id=eq.${tenantId}&select=amount,commission,status,escrow_status`),
    // What the store has up, and what is waiting on it. Capped: this is a look
    // inside, not a second copy of the store's own dashboard.
    db(cfg).select(
      'products',
      `tenant_id=eq.${tenantId}&select=id,public_code,title,price,status,images,created_at` +
        '&order=created_at.desc&limit=500'
    ),
    db(cfg).select(
      'submissions',
      `tenant_id=eq.${tenantId}&select=id,title,asking_price,seller_name,status,images,created_at` +
        '&order=created_at.desc&limit=200'
    ),
    // Never the recipient code: it is what a transfer is sent with.
    db(cfg).one(
      'payout_accounts',
      `tenant_id=eq.${tenantId}&select=bank_name,account_last4,account_name,updated_at`
    ),
    db(cfg).select(
      'payouts',
      `tenant_id=eq.${tenantId}&select=id,amount,commission,status,reference,failure_reason,attempts,sent_at,paid_at,created_at` +
        '&order=created_at.desc&limit=20'
    ),
    db(cfg).select(
      'plan_invoices',
      `tenant_id=eq.${tenantId}&select=id,tier,amount,period_start,period_end,status,paid_at,paid_via` +
        '&order=period_start.desc&limit=12'
    ),
    entitlements(cfg, tenantId),
  ]);

  if (!tenant) return json({ error: 'No such tenant' }, 404);

  // The Paystack subaccount is a credential and does not belong in a console
  // response, even an operator's. Nothing here needs it.
  delete tenant.paystack_subaccount;

  // Who is asking, for a store waiting on approval: the email the owner login
  // will be made for, and when they signed up.
  const signup =
    tenant.status === 'onboarding' && tenant.whatsapp_number
      ? await db(cfg).one(
          'signups',
          `phone=eq.${tenant.whatsapp_number}&state=eq.pending&select=email,created_at`
        )
      : null;

  // Who the owner is: the name, phone and address their account was made
  // with (migration 0037). For a store waiting on approval, that's the
  // account its sign-up email belongs to, if one exists yet: a web sign-up
  // does, a WhatsApp one gets its account when approved.
  const ownerId =
    members.find((m) => m.role === 'owner')?.user_id ??
    (signup?.email ? await db(cfg).rpc('user_id_for_email', { addr: signup.email }) : null);
  const owner =
    typeof ownerId === 'string'
      ? await db(cfg).one('account_profiles', `user_id=eq.${ownerId}&select=${COLUMNS.account_profile}`)
      : null;

  const countStatus = (rows) => countBy(rows, (r) => r.status);

  return json({
    tenant,
    signup,
    owner,
    flags,
    entitlements: entitled,
    members,
    listings: {
      counts: countStatus(products),
      recent: products.slice(0, 24),
    },
    petSite: flags.some((f) => f.flag === 'pet_listings' && f.enabled) ? await petSiteState(cfg, tenantId) : null,
    payoutAccount,
    payouts,
    billing: { price: priceFor(tenant), invoices: planInvoices },
    submissions: {
      counts: countStatus(submissions),
      pending: submissions.filter((x) => x.status === 'pending').slice(0, 20),
    },
    stats: {
      orders: orders.length,
      gmv: sum(orders.filter((o) => ['paid', 'completed'].includes(o.status)), (o) => Number(o.amount)),
      commission: sum(orders, (o) => Number(o.commission)),
      held: orders.filter((o) => o.escrow_status === 'held').length,
    },
  });
}

async function releaseQueue(cfg) {
  const orders = await db(cfg).select(
    'orders',
    'escrow_status=eq.held&select=id,tenant_id,order_code,amount,commission,paid_at,' +
      'confirm_deadline,product:products(title),buyer:buyers(name,phone)' +
      '&order=confirm_deadline.asc&limit=200'
  );

  const names = await tenantNames(cfg, orders.map((o) => o.tenant_id));
  const now = Date.now();

  return json(
    orders.map((o) => ({
      ...o,
      tenant_name: names[o.tenant_id] ?? null,
      overdue: Boolean(o.confirm_deadline && new Date(o.confirm_deadline) < now),
      seller_receives: split(o.amount, pctFrom(o)).net,
    }))
  );
}

async function listDisputes(cfg) {
  const disputes = await db(cfg).select(
    'disputes',
    'select=id,tenant_id,order_id,reason,status,outcome,resolution,opened_by,created_at,' +
      'order:orders(order_code,amount,status,escrow_status,payment_ref)' +
      '&order=status.asc,created_at.desc&limit=200'
  );

  const names = await tenantNames(cfg, disputes.map((d) => d.tenant_id));
  return json(disputes.map((d) => ({ ...d, tenant_name: names[d.tenant_id] ?? null })));
}

async function listAudit(cfg) {
  const rows = await db(cfg).select(
    'operator_audit',
    'select=id,actor,action,tenant_id,subject,detail,created_at&order=created_at.desc&limit=100'
  );
  return json(rows);
}

// ── WRITES ───────────────────────────────────────────────────────────────────

// A feature switched on or off for one store, whatever its plan says. It stays
// that way when the plan changes, until `enabled: null` hands it back.
async function setFlag(request, cfg, op, tenantId) {
  const { flag, enabled } = await request.json().catch(() => ({}));
  if (typeof flag !== 'string' || (enabled !== null && typeof enabled !== 'boolean')) {
    return json({ error: 'Need { flag, enabled }, where null means whatever the plan says' }, 400);
  }

  if (!(await loadPlans(cfg)).features.some((f) => f.key === flag)) return json({ error: 'No such feature' }, 404);
  if (!(await db(cfg).one('tenants', `id=eq.${tenantId}&select=id`))) return json({ error: 'No such tenant' }, 404);

  await db(cfg).rpc('set_tenant_feature', { target: tenantId, p_flag: flag, p_enabled: enabled });

  await audit(cfg, op.userId, 'flag.set', { tenantId, subject: flag, detail: { enabled } });
  return json({ ok: true, flag, enabled });
}

// Moving a store to another plan, and what it pays.
//
// The store's features follow by themselves (migration 0056): the new plan's,
// its add-ons, and anything switched by hand for this store, which stays.
async function setPlan(request, cfg, op, tenantId) {
  const body = await request.json().catch(() => ({}));
  const tier = body?.tier;
  const commission = Number(body?.commission_pct);
  // The monthly fee: undefined leaves it, null goes back to the plan's price,
  // a number (0 for free) is a price agreed with this store.
  let planPrice;
  if (body?.plan_price === null || body?.plan_price === '') planPrice = null;
  else if (body?.plan_price !== undefined) {
    planPrice = Number(body.plan_price);
    if (!Number.isFinite(planPrice) || planPrice < 0 || planPrice > 10_000_000) {
      return json({ error: 'The plan fee is an amount in naira, 0 for free.' }, 400);
    }
  }

  await loadPlans(cfg, { fresh: true });
  const plan = planOf(tier);
  if (!plan) return json({ error: 'Pick a plan.' }, 400);
  if (!Number.isFinite(commission) || commission < 0 || commission > 100) {
    return json({ error: 'Commission is a percentage between 0 and 100.' }, 400);
  }
  const pct = Math.round(commission * 100) / 100;

  const tenant = await db(cfg).one('tenants', `id=eq.${tenantId}&select=id,tier,commission_pct,plan_price`);
  if (!tenant) return json({ error: 'No such tenant' }, 404);
  if (plan.price == null && (planPrice !== undefined ? planPrice : tenant.plan_price) == null) {
    return json({ error: `${plan.name} has no price yet. Enter what this store pays, 0 for free.` }, 400);
  }

  await db(cfg).update(
    'tenants',
    `id=eq.${tenantId}`,
    { tier, commission_pct: pct, ...(planPrice !== undefined ? { plan_price: planPrice } : {}) },
    { returning: false }
  );

  await audit(cfg, op.userId, 'tenant.plan', {
    tenantId,
    detail: {
      from: { tier: tenant.tier, commission_pct: Number(tenant.commission_pct), plan_price: tenant.plan_price ?? null },
      to: { tier, commission_pct: pct, ...(planPrice !== undefined ? { plan_price: planPrice } : {}) },
    },
  });

  return json({ ok: true, tier, commission_pct: pct });
}

// A plan fee paid some other way (a transfer to the platform's account, cash):
// the operator records it, which settles the month and restores a paused
// store, exactly as a Paystack payment would.
async function recordPlanPayment(request, cfg, op, tenantId) {
  const { note } = await request.json().catch(() => ({}));
  const tenant = await db(cfg).one(
    'tenants',
    `id=eq.${tenantId}&select=id,slug,name,tier,status,whatsapp_number,billing_status,paid_until,plan_price,addons_fee,auto_renew`
  );
  if (!tenant) return json({ error: 'No such tenant' }, 404);
  if (!priceFor(tenant)) return json({ error: 'This store pays no plan fee.' }, 409);
  if (!tenant.paid_until) return json({ error: 'This store has not been approved yet.' }, 409);

  const invoice = await ensureInvoice(cfg, tenant, { force: true });
  const result = await settleInvoice(cfg, invoice, { via: 'manual', say: ownerSay(cfg) });
  await audit(cfg, op.userId, 'billing.record', {
    tenantId,
    subject: invoice.payment_ref,
    detail: { amount: Number(invoice.amount), period_end: invoice.period_end, note: note ?? null },
  });
  return json({ ok: result.settled, paid_until: result.paidUntil ?? null });
}

// Holding a store's payouts: they keep accruing, and wait. Released by
// unpausing, which also sends what is owed.
async function setPayoutsPaused(request, cfg, op, tenantId) {
  const { paused } = await request.json().catch(() => ({}));
  if (typeof paused !== 'boolean') return json({ error: 'Need { paused }' }, 400);

  const rows = await db(cfg).update('tenants', `id=eq.${tenantId}`, { payouts_paused: paused });
  if (!rows.length) return json({ error: 'No such tenant' }, 404);

  await audit(cfg, op.userId, paused ? 'payouts.pause' : 'payouts.resume', { tenantId });

  let sent = 0;
  if (!paused) {
    const pending = await db(cfg).select(
      'payouts',
      `tenant_id=eq.${tenantId}&status=eq.pending&select=${COLUMNS.payout}&order=created_at.asc&limit=100`
    );
    for (const p of pending) if ((await sendPayout(cfg, p).catch(() => null)) === 'sent') sent += 1;
  }
  return json({ ok: true, paused, sent });
}

// A pet store's site: on a connection of its own, or back to the Worker's
// settings (lib/petSite.js).
async function setPetSite(request, cfg, op, tenantId) {
  const { own } = await request.json().catch(() => ({}));
  if (typeof own !== 'boolean') return json({ error: 'Need { own }' }, 400);
  const pets = await db(cfg).one('tenant_features', `tenant_id=eq.${tenantId}&flag=eq.pet_listings&enabled=eq.true&select=tenant_id`);
  if (!pets) return json({ error: "This store doesn't list pets" }, 409);

  if (own) {
    const done = await adoptPetSite(cfg, tenantId, op.userId);
    if (done.error) return json({ error: done.error }, 409);
  } else {
    await releasePetSite(cfg, tenantId);
  }
  await audit(cfg, op.userId, own ? 'pet_site.own' : 'pet_site.shared', { tenantId });
  return json({ ok: true });
}

// One more go at a payout that is stuck: Paystack refused it, or it used up
// its attempts. The attempt count starts again.
async function retryPayout(cfg, op, payoutId) {
  const payout = await db(cfg).one('payouts', `id=eq.${payoutId}&select=${COLUMNS.payout}`);
  if (!payout) return json({ error: 'No such payout' }, 404);
  if (payout.status !== 'pending') return json({ error: `This payout is ${payout.status}, not waiting.` }, 409);

  await db(cfg).update('payouts', `id=eq.${payoutId}`, { attempts: 0 }, { returning: false });
  const result = await sendPayout(cfg, { ...payout, attempts: 0 });

  await audit(cfg, op.userId, 'payouts.retry', {
    tenantId: payout.tenant_id,
    subject: payout.reference,
    detail: { result },
  });
  return json({ ok: result === 'sent', result });
}

const STORE_TYPES = ['consignment', 'brand'];
const CATEGORIES = ['thrift', 'fashion', 'bags-shoes', 'beauty', 'gadgets', 'home', 'other'];

// Correcting a store's details: its name, number, type and category. The slug
// stays: it is inside every link the store has already shared.
async function setDetails(request, cfg, op, tenantId) {
  const body = await request.json().catch(() => ({}));

  const tenant = await db(cfg).one(
    'tenants',
    `id=eq.${tenantId}&select=id,name,status,whatsapp_number,store_type,category`
  );
  if (!tenant) return json({ error: 'No such tenant' }, 404);

  const patch = {};

  if (body.name !== undefined) {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 60) return json({ error: 'A name is 2 to 60 characters.' }, 400);
    patch.name = name;
  }

  if (body.whatsapp_number !== undefined) {
    const number = normalizeNumber(body.whatsapp_number);
    if (number === undefined) {
      return json({ error: "That isn't a WhatsApp number. Use e.g. 08012345678 or 2348012345678." }, 400);
    }
    patch.whatsapp_number = number;
  }

  if (body.store_type !== undefined) {
    if (body.store_type !== null && !STORE_TYPES.includes(body.store_type)) {
      return json({ error: 'Bad store type' }, 400);
    }
    patch.store_type = body.store_type;
  }

  if (body.category !== undefined) {
    if (body.category !== null && !CATEGORIES.includes(body.category)) {
      return json({ error: 'Bad category' }, 400);
    }
    patch.category = body.category;
  }

  if (!Object.keys(patch).length) return json({ error: 'Nothing to change.' }, 400);

  try {
    await db(cfg).update('tenants', `id=eq.${tenantId}`, patch, { returning: false });
  } catch (err) {
    if (err instanceof SupabaseError && err.status === 409) {
      return json({ error: 'That number already belongs to another store.' }, 409);
    }
    throw err;
  }

  // A store still waiting for approval finds its sign-up by number, which is
  // how approval knows whom to create and where to send the news.
  const moved = patch.whatsapp_number && patch.whatsapp_number !== tenant.whatsapp_number;
  if (moved && tenant.status === 'onboarding' && tenant.whatsapp_number) {
    await db(cfg)
      .update('signups', `phone=eq.${tenant.whatsapp_number}`, { phone: patch.whatsapp_number }, { returning: false })
      .catch((err) => console.warn('signup not moved:', err?.message ?? err));
  }

  const from = Object.fromEntries(Object.keys(patch).map((k) => [k, tenant[k] ?? null]));
  await audit(cfg, op.userId, 'tenant.details', { tenantId, detail: { from, to: patch } });

  return json({ ok: true, ...patch });
}

async function setStatus(request, cfg, op, tenantId) {
  const { status } = await request.json().catch(() => ({}));
  if (!['onboarding', 'active', 'suspended'].includes(status)) {
    return json({ error: 'Bad status' }, 400);
  }

  const tenant = await db(cfg).one(
    'tenants',
    `id=eq.${tenantId}&select=id,slug,name,tier,status,whatsapp_number`
  );
  if (!tenant) return json({ error: 'No such tenant' }, 404);

  // Approving a store that signed up over WhatsApp: its owner account is made
  // now, before the status flips, so a failure leaves it pending to try again
  // rather than live with nobody able to sign in.
  let approval = null;
  if (tenant.status === 'onboarding' && status === 'active') {
    cfg.publicOrigin = originOf(request, cfg);
    try {
      approval = await approveStore(cfg, tenant, { origin: cfg.publicOrigin });
    } catch (err) {
      console.error('approval failed:', err?.message ?? err);
      return json({ error: 'Could not create the owner account. Nothing changed; try again.' }, 502);
    }
  }

  await db(cfg).update('tenants', `id=eq.${tenantId}`, { status }, { returning: false });

  // Approval starts the free period (once; see startTrial).
  if (approval) await startTrial(cfg, tenantId).catch((err) => console.error('trial not started:', err?.message ?? err));

  let notified = null;
  if (approval) {
    notified = await tellApproved(cfg, tenant, approval);
    await db(cfg).del('signups', `phone=eq.${tenant.whatsapp_number}`);
  }

  await audit(cfg, op.userId, approval ? 'tenant.approve' : 'tenant.status', {
    tenantId,
    detail: approval ? { status, notified, existing_account: approval.existingAccount } : { status },
  });

  return json({
    ok: true,
    status,
    notified,
    // Only when WhatsApp could not deliver it, so the operator can pass it on
    // some other way. It is a login link; it is not echoed otherwise.
    link: notified === false ? approval.link : null,
  });
}

async function tellApproved(cfg, tenant, { signup, link }) {
  if (!cfg.wahaUrl) return false;
  try {
    await sendText(
      cfg,
      cfg.wahaSession,
      signup.chat_id,
      approvedMessage({
        name: tenant.name,
        slug: tenant.slug,
        link,
        email: signup.email,
        origin: cfg.publicOrigin,
      })
    );
    return true;
  } catch (err) {
    console.error('approval message failed:', err?.message ?? err);
    return false;
  }
}

// Releasing a hold by hand — a buyer who confirmed by phone, or a dispute
// settled in the seller's favour.
//
// Goes through the same releaseEscrow() the sweep and the confirm link use, so
// there is one code path that pays a seller and one place where that can be
// wrong.
async function forceRelease(request, cfg, op, orderId) {
  const { reason } = await request.json().catch(() => ({}));

  const order = await db(cfg).one(
    'orders',
    `id=eq.${orderId}&select=id,tenant_id,order_code,amount,commission,escrow_status,confirmed_at`
  );
  if (!order) return json({ error: 'No such order' }, 404);
  if (order.escrow_status !== 'held') {
    return json({ ok: true, already: true, escrow_status: order.escrow_status });
  }

  const { released } = await releaseEscrow(cfg, order, { reason: 'operator' });

  await audit(cfg, op.userId, 'escrow.release', {
    tenantId: order.tenant_id,
    subject: order.order_code,
    detail: { reason: reason ?? null, amount: order.amount },
  });

  return json({ ok: true, released });
}

// Resolving a dispute, which is the one thing a tenant may never do to a
// dispute raised against them — the policies allow insert only.
//
// Three outcomes, and only one of them moves money back:
//   released   the seller was right; the hold goes to them
//   refunded   the buyer was right; the hold is returned
//   no_action  nothing was owed either way
async function resolveDispute(request, cfg, op, disputeId) {
  const { outcome, resolution } = await request.json().catch(() => ({}));
  if (!['released', 'refunded', 'no_action'].includes(outcome)) {
    return json({ error: 'Bad outcome' }, 400);
  }

  const dispute = await db(cfg).one(
    'disputes',
    `id=eq.${disputeId}&select=id,tenant_id,order_id,status`
  );
  if (!dispute) return json({ error: 'No such dispute' }, 404);
  if (dispute.status === 'resolved') {
    return json({ ok: true, already: true });
  }

  const order = await db(cfg).one(
    'orders',
    `id=eq.${dispute.order_id}&select=id,tenant_id,order_code,product_id,variant_id,variant_name,buyer_id,amount,commission,status,escrow_status,confirmed_at,payment_ref,paid_at`
  );

  let moved = null;

  if (outcome === 'released' && order?.escrow_status === 'held') {
    const { released } = await releaseEscrow(cfg, order, { reason: 'dispute_resolved' });
    moved = released ? 'released' : null;
  }

  // A refund goes back to the buyer's card through Paystack (lib/refunds.js),
  // and only while Vendwyze still holds the payment. Once it has been released
  // to the store, deciding for the buyer records the decision and the store
  // and buyer settle it between them. Moving money that cannot be pulled back
  // takes an owner.
  if (outcome === 'refunded' && order && order.status !== 'refunded') {
    const preview = await refundPreview(cfg, order);
    if (!preview.refundable) {
      moved = 'recorded';
    } else {
      if (op.level !== 'owner') return json({ error: 'A refund needs an owner on the admin team.' }, 403);
      try {
        const refund = await refundOrder(cfg, order, { reason: resolution ?? 'Dispute resolved for the buyer', via: 'dispute', by: op.userId });
        moved = refund.status === 'failed' ? 'refund_failed' : 'refunded';
      } catch (err) {
        if (err instanceof RefundError) return json({ error: err.message }, err.status);
        throw err;
      }
    }
  }

  await db(cfg).update(
    'disputes',
    `id=eq.${disputeId}`,
    {
      status: 'resolved',
      outcome,
      resolution: resolution ?? null,
      resolved_by: op.userId,
      resolved_at: new Date().toISOString(),
    },
    { returning: false }
  );

  await audit(cfg, op.userId, 'dispute.resolve', {
    tenantId: dispute.tenant_id,
    subject: order?.order_code ?? disputeId,
    detail: { outcome, moved, payment_ref: order?.payment_ref ?? null, resolution: resolution ?? null },
  });

  return json({ ok: true, outcome, moved });
}

// ── helpers ──────────────────────────────────────────────────────────────────

// POST /api/admin/tenants/:id/members/:userId/link
//
// A fresh set-password link for somebody on a store's team: an invitation that
// never worked, or a forgotten password. Shown to copy or send; it lands on
// /welcome, which only redeems it when they press Continue.
async function storeMemberLink(cfg, op, tenantId, userId) {
  const member = await db(cfg).one(
    'tenant_members',
    `tenant_id=eq.${tenantId}&user_id=eq.${userId}&select=user_id,email,role`
  );
  if (!member) return json({ error: 'Not on this store’s team.' }, 404);
  if (!member.email) return json({ error: 'No email on file for them.' }, 409);

  let link = null;
  try {
    ({ link } = await generateInvite(cfg, member.email, { type: 'recovery', origin: cfg.publicOrigin ?? null, landing: '/welcome' }));
  } catch (err) {
    console.error('member link failed:', err?.message ?? err);
  }
  if (!link) return json({ error: 'Could not make a link just now. Try again shortly.' }, 502);

  await audit(cfg, op.userId, 'member.link', { tenantId, subject: member.email, detail: { role: member.role } });
  return json({ ok: true, link });
}

// ── REFUNDS ──────────────────────────────────────────────────────────────────

// Payment problems by what they are about: money coming in, or money going
// out to stores (lib/problems.js, lib/reconcile.js).
const PAYMENT_KINDS = ['unmatched_payment', 'unsettled_payment', 'amount_mismatch', 'missing_payment'];
const TRANSFER_KINDS = ['payout_mismatch', 'unknown_transfer'];

// A payout the platform owes and is not getting to the store: Paystack
// refused it, it ran out of attempts, or it went to Paystack over a day ago
// and Paystack never said it arrived.
const SENDING_TOO_LONG_MS = 86_400_000;
function stuckPayout(p) {
  if (p.status === 'pending') return Boolean(p.failure_reason) || p.attempts >= MAX_ATTEMPTS;
  if (p.status === 'sending') return Boolean(p.sent_at) && Date.now() - new Date(p.sent_at).getTime() > SENDING_TOO_LONG_MS;
  return false;
}

// GET /api/admin/money: everything about money that needs a person, in one
// place. Failed payouts and refunds are read from their own rows; payments
// nobody could match, and webhooks Paystack did not sign, from
// payment_problems (lib/problems.js).
async function moneyProblems(cfg) {
  const [problems, payouts, refunds, lastRun] = await Promise.all([
    db(cfg).select(
      'payment_problems',
      'resolved_at=is.null&select=id,kind,reference,amount,detail,first_seen,last_seen&order=last_seen.desc&limit=200'
    ),
    db(cfg).select(
      'payouts',
      'status=in.(pending,sending)&select=id,tenant_id,amount,status,reference,failure_reason,attempts,sent_at,created_at' +
        '&order=created_at.asc&limit=500'
    ),
    db(cfg).select(
      'refunds',
      'status=eq.failed&select=id,tenant_id,paid,amount,platform_fee,reason,failure_reason,requested_via,created_at,' +
        'order:orders(order_code,payment_ref)&order=created_at.desc&limit=200'
    ),
    db(cfg).one('reconciliation_runs', `select=${COLUMNS.reconciliation_run}&order=ran_at.desc`),
  ]);
  const stuck = payouts.filter(stuckPayout);
  const names = await tenantNames(cfg, [...stuck, ...refunds].map((r) => r.tenant_id));
  const named = (r) => ({ ...r, tenant_name: names[r.tenant_id] ?? null });

  return json({
    payments: problems.filter((p) => PAYMENT_KINDS.includes(p.kind)),
    transfers: problems.filter((p) => TRANSFER_KINDS.includes(p.kind)),
    badSignatures: problems.filter((p) => p.kind === 'bad_signature'),
    payouts: stuck.map(named),
    refunds: refunds.map(named),
    // The last daily check against Paystack (lib/reconcile.js).
    lastRun: lastRun ?? null,
  });
}

// POST /api/admin/reconcile: the daily check, now. Settles what Paystack's
// record settles, like the scheduled run, so it is an owner's, and audited.
async function reconcileNow(cfg, op) {
  if (!cfg.paystackKey) return json({ error: 'Paystack is not set up on the platform yet.' }, 503);
  const run = await reconcile(cfg);
  await audit(cfg, op.userId, 'reconcile.run', {
    detail: { payments: run.payments, transfers: run.transfers, settled_late: run.settled_late, problems: run.problems, error: run.error },
  });
  return json({ ok: !run.error, run });
}

// POST /api/admin/problems/:id/resolve { note }: an owner has dealt with it
// (found the order, refunded the payment by hand, fixed the key) and says how.
async function resolveProblem(request, cfg, op, problemId) {
  const body = await request.json().catch(() => ({}));
  const note = String(body?.note ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);
  if (note.length < 3) return json({ error: 'Say what was done about it.' }, 400);

  const rows = await db(cfg).update(
    'payment_problems',
    `id=eq.${problemId}&resolved_at=is.null`,
    { resolved_at: new Date().toISOString(), resolved_by: op.userId, resolution: note }
  );
  if (!rows.length) return json({ error: 'Already sorted, or no such problem.' }, 409);

  await audit(cfg, op.userId, 'problem.resolve', {
    subject: rows[0].reference ?? rows[0].key,
    detail: { kind: rows[0].kind, amount: rows[0].amount, note },
  });
  return json({ ok: true });
}

async function listRefunds(cfg) {
  const rows = await db(cfg).select(
    'refunds',
    'select=id,tenant_id,order_id,paid,fee,platform_fee,amount,reason,status,failure_reason,requested_via,created_at,processed_at,' +
      'order:orders(order_code,payment_ref)&order=created_at.desc&limit=200'
  );
  const names = await tenantNames(cfg, rows.map((r) => r.tenant_id));
  return json(rows.map((r) => ({ ...r, tenant_name: names[r.tenant_id] ?? null })));
}

async function retryRefundRoute(cfg, op, refundId) {
  try {
    const refund = await retryRefund(cfg, refundId);
    await audit(cfg, op.userId, 'refund.retry', { tenantId: refund.tenant_id, subject: refundId, detail: { status: refund.status } });
    return json({ ok: true, status: refund.status, failure_reason: refund.failure_reason ?? null });
  } catch (err) {
    if (err instanceof RefundError) return json({ error: err.message }, err.status);
    throw err;
  }
}

// POST /api/admin/orders/:id/refund { reason, relist? }: from the release
// queue, for a held payment that should go back to the buyer rather than on
// to the store.
async function refundFromConsole(request, cfg, op, orderId) {
  const body = await request.json().catch(() => ({}));
  const reason = String(body?.reason ?? '').trim();
  if (!reason) return json({ error: 'Say why, for the audit log and the buyer.' }, 400);

  const order = await db(cfg).one(
    'orders',
    `id=eq.${orderId}&select=id,tenant_id,order_code,product_id,variant_id,variant_name,buyer_id,amount,status,escrow_status,payment_ref,paid_at`
  );
  if (!order) return json({ error: 'No such order' }, 404);

  try {
    const refund = await refundOrder(cfg, order, { reason, via: 'operator', by: op.userId, relist: body?.relist === true });
    await audit(cfg, op.userId, 'refund.create', {
      tenantId: order.tenant_id,
      subject: order.order_code,
      detail: { paid: refund.paid, fee: refund.fee, amount: refund.amount, status: refund.status, reason },
    });
    return json({ ok: true, status: refund.status, amount: refund.amount, fee: refund.fee });
  } catch (err) {
    if (err instanceof RefundError) return json({ error: err.message }, err.status);
    throw err;
  }
}

async function tenantNames(cfg, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return {};

  const rows = await db(cfg).select('tenants', `id=in.(${unique.join(',')})&select=id,name`);
  return Object.fromEntries(rows.map((t) => [t.id, t.name]));
}

function pctFrom(order) {
  const gross = Number(order.amount) || 0;
  if (!gross) return 0;
  return ((Number(order.commission) || 0) / gross) * 100;
}

function sum(rows, pick) {
  return (rows ?? []).reduce((n, r) => n + (pick(r) || 0), 0);
}

function countBy(rows, pick) {
  const out = {};
  for (const r of rows) out[pick(r)] = (out[pick(r)] ?? 0) + 1;
  return out;
}
