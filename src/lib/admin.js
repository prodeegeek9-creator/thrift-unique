import { consoleSupabase } from './supabase.js';

// The operator console's data layer.
//
// Unlike every other module in lib/, this one does not talk to Supabase. It
// cannot: the console reads across tenants, and every RLS policy is strictly
// tenant-scoped with no admin exception. So it calls the Worker, which holds
// the service key and checks operator status in one place.
//
// The access token goes in the Authorization header and the Worker resolves it
// with Supabase rather than decoding it — the browser is never asked whether
// it is an admin, it is told what it may see.

// The token is the console's own session (src/lib/adminAuth.jsx), never a
// store's: being signed in to a store opens nothing here.
async function call(path, { method = 'GET', body } = {}) {
  const { data } = await consoleSupabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Not signed in');

  const res = await fetch(`/api/admin${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const payload = await res.json().catch(() => ({}));

  if (!res.ok) {
    const err = new Error(payload.error ?? `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

// Whether the signed-in person is an operator at all, and at what level.
//
// Returns null rather than throwing on 403, because "you are not an operator"
// is the ordinary answer for almost everyone who is signed in — it is not an
// error condition, it is the reason the console does not render.
export async function whoAmI() {
  try {
    return await call('/me');
  } catch (err) {
    if (err.status === 403) return null;
    throw err;
  }
}

export const fetchOverview = () => call('/overview');
export const fetchTenants = () => call('/tenants');
export const fetchTenant = (id) => call(`/tenants/${id}`);
export const fetchReleaseQueue = () => call('/escrow');
export const fetchDisputes = () => call('/disputes');
export const fetchAudit = () => call('/audit');

// The AI and bot logs (worker/routes/adminLogs.js). Each takes an optional
// store, and `before` — the oldest timestamp already shown — for the next page.
const query = (params) => {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  return q.size ? `?${q}` : '';
};
export const fetchAiLog = ({ tenant, before } = {}) => call(`/ai${query({ tenant, before })}`);
export const fetchBotLog = ({ tenant, chat, before } = {}) => call(`/bot${query({ tenant, chat, before })}`);

// enabled: true or false for this store only, null for whatever its plan says.
export const setFlag = (tenantId, flag, enabled) =>
  call(`/tenants/${tenantId}/flags`, { method: 'POST', body: { flag, enabled } });

export const setTenantStatus = (tenantId, status) =>
  call(`/tenants/${tenantId}/status`, { method: 'POST', body: { status } });

// planPrice: undefined leaves the monthly fee alone, null returns it to the
// plan's price, a number (0 for free) sets this store's own.
export const setPlan = (tenantId, tier, commissionPct, planPrice) =>
  call(`/tenants/${tenantId}/plan`, {
    method: 'POST',
    body: { tier, commission_pct: commissionPct, ...(planPrice !== undefined ? { plan_price: planPrice } : {}) },
  });

export const recordPlanPayment = (tenantId, note) =>
  call(`/tenants/${tenantId}/billing/record`, { method: 'POST', body: { note } });

export const setDetails = (tenantId, details) =>
  call(`/tenants/${tenantId}/details`, { method: 'POST', body: details });

// What the platform sells, how listings are shaped, and what didn't go through
// (worker/routes/adminCore.js).
export const fetchPlans = () => call('/plans');
export const savePlan = (plan) => call('/plans', { method: 'POST', body: plan });
export const saveAddon = (addon) => call('/addons', { method: 'POST', body: addon });
export const setStoreAddon = (tenantId, body) => call(`/tenants/${tenantId}/addon`, { method: 'POST', body });
export const setStoreLimit = (tenantId, body) => call(`/tenants/${tenantId}/limit`, { method: 'POST', body });
export const fetchTemplates = () => call('/templates');
export const saveTemplate = (template) => call('/templates', { method: 'POST', body: template });
export const fetchWhatsapp = () => call('/whatsapp');
export const addWhatsappNumber = (label) => call('/whatsapp/numbers', { method: 'POST', body: { label } });
export const fetchWhatsappNumber = (session) => call(`/whatsapp/numbers/${session}`);
// action: 'link', 'use' or 'remove'
export const changeWhatsappNumber = (session, action) => call(`/whatsapp/numbers/${session}/${action}`, { method: 'POST', body: {} });
export const saveWhatsappSettings = (body) => call('/whatsapp/settings', { method: 'POST', body });
export const fetchJobs = () => call('/jobs');
export const retryJob = (id) => call(`/jobs/${id}/retry`, { method: 'POST', body: {} });

// The admin team. Adding somebody new returns a one-time sign-in link to pass
// on to them; somebody who already has an account just signs in.
export const fetchTeam = () => call('/team');
export const addToTeam = (email, level) => call('/team', { method: 'POST', body: { email, level } });
export const setTeamLevel = (userId, level) => call(`/team/${userId}`, { method: 'POST', body: { level } });
export const removeFromTeam = (userId) => call(`/team/${userId}`, { method: 'POST', body: { remove: true } });
export const newTeamLink = (userId) => call(`/team/${userId}/link`, { method: 'POST', body: {} });

// A new set-password link for somebody on a store's team.
export const newMemberLink = (tenantId, userId) =>
  call(`/tenants/${tenantId}/members/${userId}/link`, { method: 'POST', body: {} });

export const setPetSite = (tenantId, own) => call(`/tenants/${tenantId}/pet-site`, { method: 'POST', body: { own } });

export const setPayoutsPaused = (tenantId, paused) =>
  call(`/tenants/${tenantId}/payouts-paused`, { method: 'POST', body: { paused } });

export const retryPayout = (payoutId) => call(`/payouts/${payoutId}/retry`, { method: 'POST', body: {} });

export const forceRelease = (orderId, reason) =>
  call(`/escrow/${orderId}/release`, { method: 'POST', body: { reason } });

// Refunds: the list, retrying one Paystack refused, and refunding a held
// payment from the release queue.
// Money that needs a person: payments nobody can match, payouts and refunds
// that aren't getting through, webhooks Paystack did not sign.
export const fetchMoney = () => call('/money');
export const resolveProblem = (id, note) => call(`/problems/${id}/resolve`, { method: 'POST', body: { note } });
// The daily check against Paystack, now (worker/lib/reconcile.js).
export const runReconcile = () => call('/reconcile', { method: 'POST', body: {} });

export const fetchRefunds = () => call('/refunds');
export const retryRefund = (id) => call(`/refunds/${id}/retry`, { method: 'POST', body: {} });
export const refundFromConsole = (orderId, reason) =>
  call(`/orders/${orderId}/refund`, { method: 'POST', body: { reason } });

export const resolveDispute = (disputeId, outcome, resolution) =>
  call(`/disputes/${disputeId}/resolve`, { method: 'POST', body: { outcome, resolution } });

// What each audit action reads as in the log. Unknown actions render their raw
// name rather than being hidden — an action nobody wrote a label for is still
// something that happened.
export const AUDIT_LABELS = {
  'flag.set': 'Changed a feature flag',
  'tenant.status': 'Changed a store’s status',
  'tenant.approve': 'Approved a new store',
  'tenant.plan': 'Changed a store’s plan or commission',
  'tenant.addon': 'Changed a store’s add-ons',
  'tenant.limit': 'Changed a store’s limit',
  'plan.create': 'Made a new plan',
  'plan.update': 'Changed a plan',
  'addon.create': 'Made a new add-on',
  'addon.update': 'Changed an add-on',
  'template.create': 'Made a new listing template',
  'template.update': 'Changed a listing template',
  'whatsapp.number_added': 'Added a WhatsApp number',
  'whatsapp.number_linking': 'Started linking a WhatsApp number',
  'whatsapp.number_switched': 'Moved stores to another WhatsApp number',
  'whatsapp.number_removed': 'Removed a WhatsApp number',
  'whatsapp.settings': 'Changed the WhatsApp alerts or limits',
  'job.retry': 'Retried a background job',
  'tenant.details': 'Edited a store’s details',
  'pet_site.own': 'Gave a pet store’s site its own connection',
  'pet_site.shared': 'Put a pet store’s site back on the shared settings',
  'payouts.pause': 'Paused a store’s payouts',
  'payouts.resume': 'Resumed a store’s payouts',
  'payouts.retry': 'Retried a payout',
  'billing.record': 'Recorded a plan fee paid another way',
  'escrow.release': 'Released held funds',
  'dispute.resolve': 'Resolved a dispute',
  'team.add': 'Added somebody to the admin team',
  'team.level': 'Changed an admin’s level',
  'team.remove': 'Removed somebody from the admin team',
  'team.link': 'Made a new sign-in link for an admin',
  'member.link': 'Made a new sign-in link for a store member',
  'refund.create': 'Refunded a buyer',
  'refund.retry': 'Retried a refund',
  'problem.resolve': 'Marked a money problem sorted',
  'reconcile.run': 'Checked the books against Paystack',
};
