import { supabase } from './supabase.js';
import { formatNaira } from './money.js';
import { planName } from './features.js';

// What has been done in the store, newest first, from tenant_audit (migration
// 0056). The database writes it; owners and managers can read it.

const PAGE = 50;

export async function fetchActivity(tenantId, before = null) {
  if (!tenantId) return { rows: [], next: null };
  let q = supabase
    .from('tenant_audit')
    .select('id, actor, source, action, subject_id, subject, changes, created_at')
    .eq('tenant_id', tenantId)
    .order('id', { ascending: false })
    .limit(PAGE);
  if (before) q = q.lt('id', before);
  const { data, error } = await q;
  if (error) throw error;
  return { rows: data, next: data.length === PAGE ? data.at(-1).id : null };
}

const ACTIONS = {
  'listing.created': 'Listed',
  'listing.updated': 'Edited',
  'listing.sold': 'Sold',
  'listing.archived': 'Removed',
  'listing.live': 'Put back on sale',
  'listing.deleted': 'Deleted',
  'listing.options': 'Changed the options of',
  'team.added': 'Added to the team:',
  'team.removed': 'Removed from the team:',
  'team.role': 'Changed the role of',
  'store.updated': 'Changed the store details of',
  'storefront.updated': 'Changed the store page of',
  'store.plan': 'Changed the plan of',
};
export const actionLabel = (action) => ACTIONS[action] ?? action;

const FIELDS = {
  title: 'Name', description: 'Description', price: 'Price', condition: 'Condition', quantity_available: 'Stock', images: 'Photos',
  allow_negotiation: 'Offers', attributes: 'Details', variant_label: 'Options are by', template_id: 'Kind of item', role: 'Role', name: 'Store name',
  logo_url: 'Logo', brand_color: 'Colour', whatsapp_number: 'WhatsApp number', tier: 'Plan', commission_pct: 'Commission',
  status: 'Status', category: 'Category',
  about: 'About', cover_url: 'Cover photo', address: 'Address', city: 'Town', state: 'State', hours: 'Opening hours', phone: 'Phone',
  email: 'Email', instagram: 'Instagram', delivery: 'Delivery areas', delivery_note: 'Delivery note', seo_title: 'Search title',
  seo_description: 'Search description',
};
// Too long, or meaningless, to show both sides of.
const ONLY_NAMED = ['description', 'images', 'attributes', 'template_id', 'logo_url', 'brand_color', 'about', 'cover_url', 'delivery',
  'delivery_note', 'seo_description'];

const shown = (key, v) => {
  if (v == null || v === '') return 'none';
  if (key === 'price') return formatNaira(v);
  if (key === 'tier') return planName(v);
  if (key === 'commission_pct') return `${Number(v)}%`;
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  return String(v).replace(/_/g, ' ');
};

// ["Price: ₦5,000 to ₦4,500", "Photos changed"]
export function changeLines({ action, changes }) {
  return Object.entries(changes ?? {})
    // The action already says so.
    .filter(([key]) => !(key === 'status' && action.startsWith('listing.')))
    .filter(([key]) => key in FIELDS)
    .map(([key, [before, after]]) => {
      if (ONLY_NAMED.includes(key)) return `${FIELDS[key]} changed`;
      if (before == null) return `${FIELDS[key]}: ${shown(key, after)}`;
      return `${FIELDS[key]}: ${shown(key, before)} to ${shown(key, after)}`;
    });
}
