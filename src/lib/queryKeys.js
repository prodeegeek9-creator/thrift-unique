// Every TanStack Query key in the app, in one place.
//
// Keys are tenant-scoped from the first segment down, which matters more here
// than in a single-tenant app: switching stores in the sidebar must not show
// the previous store's listings for a frame while the new ones load. Because
// the tenant id is inside the key, the cache simply has no entry to show.
//
// Written as functions rather than arrays so a typo is a runtime error at the
// call site instead of a silently separate cache entry.
export const keys = {
  tenant: (t) => ['tenant', t],

  listings: (t, filter = 'all') => ['tenant', t, 'listings', filter],
  listing: (t, id) => ['tenant', t, 'listing', id],
  listingCounts: (t) => ['tenant', t, 'listings', 'counts'],
  lowStock: (t) => ['tenant', t, 'listings', 'low'],
  stockHistory: (t, id) => ['tenant', t, 'listing', id, 'stock'],
  stockSettings: (t) => ['tenant', t, 'stock-settings'],
  channelPosts: (t, ids) => ['tenant', t, 'channel-posts', ids],

  submissions: (t, status = 'pending') => ['tenant', t, 'submissions', status],
  submissionCounts: (t) => ['tenant', t, 'submissions', 'counts'],
  consignorAccounts: (t) => ['tenant', t, 'submissions', 'accounts'],
  accountChanges: (t) => ['tenant', t, 'submissions', 'account-changes'],

  orders: (t, filter = 'all') => ['tenant', t, 'orders', filter],
  order: (t, id) => ['tenant', t, 'order', id],
  orderRefund: (t, id) => ['tenant', t, 'order', id, 'refund'],

  payouts: (t) => ['tenant', t, 'payouts'],
  balance: (t) => ['tenant', t, 'balance'],
  payoutAccount: (t) => ['tenant', t, 'payout-account'],
  banks: (t) => ['tenant', t, 'banks'],

  contacts: (t, search = '') => ['tenant', t, 'contacts', search],
  disputes: (t) => ['tenant', t, 'disputes'],

  analytics: (t, from, to) => ['tenant', t, 'analytics', from, to],
  usage: (t) => ['tenant', t, 'usage'],
  billingSummary: (t) => ['tenant', t, 'billing-summary'],

  entitlements: (t) => ['tenant', t, 'entitlements'],
  activity: (t) => ['tenant', t, 'activity'],
  templates: (t) => ['tenant', t, 'templates'],

  staff: (t) => ['tenant', t, 'staff'],
  photoSettings: (t) => ['tenant', t, 'photo-settings'],
  websites: (t) => ['tenant', t, 'websites'],
  websiteListings: (t, id) => ['tenant', t, 'websites', id, 'listings'],
  websiteOptions: (t, id, type) => ['tenant', t, 'website-options', id, type],
  channels: (t) => ['tenant', t, 'channels'],
  overview: (t) => ['tenant', t, 'overview'],
};

// Everything under one store. Used after a mutation that could plausibly touch
// more than the thing it changed — marking an item sold moves a listing, the
// overview counts and the analytics totals at once.
export const tenantScope = (t) => ({ queryKey: ['tenant', t] });
