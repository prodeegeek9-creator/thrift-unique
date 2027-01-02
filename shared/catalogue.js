// What a store page is showing, as its address says it:
//
//   ?q=denim&category=Jeans&condition=good&min=5000&max=20000&sort=price_asc&f_gender=Male
//
// Read by the Worker, which asks public_catalogue() for it (migration 0065),
// and by the page, which writes it, so a filtered page can be shared.

export const PAGE_SIZE = 24;
export const SORTS = { new: 'Newest', price_asc: 'Lowest price', price_desc: 'Highest price' };
export const CONDITIONS = { brand_new: 'Brand new', excellent: 'Excellent', good: 'Good', fair: 'Fair' };
const MAX_ATTRS = 12;

const text = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const money = (v) => {
  const n = Number(String(v ?? '').replace(/[,₦\s]/g, '') || NaN);
  return Number.isFinite(n) && n >= 0 && n < 1e10 ? n : undefined;
};

// Anything that isn't a filter, or isn't a sensible one, is left out.
export function readFilters(params) {
  const out = {};
  const q = text(params.get('q'), 80);
  if (q) out.q = q;
  const category = text(params.get('category'), 60);
  if (category) out.category = category;
  if (Object.hasOwn(CONDITIONS, params.get('condition') ?? '')) out.condition = params.get('condition');
  for (const edge of ['min', 'max']) {
    const n = money(params.get(edge));
    if (n !== undefined) out[edge] = n;
  }
  if (params.get('sort') !== 'new' && Object.hasOwn(SORTS, params.get('sort') ?? '')) out.sort = params.get('sort');
  const attrs = {};
  for (const [name, value] of params) {
    const key = /^f_([a-z][a-z0-9_]{0,40})$/.exec(name)?.[1];
    if (key && text(value, 80) && Object.keys(attrs).length < MAX_ATTRS) attrs[key] = text(value, 80);
  }
  if (Object.keys(attrs).length) out.attrs = attrs;
  return out;
}

// The same filters always give the same string, which is how the page knows
// the items that came with it are the ones it wants.
export function filterQuery(filters = {}) {
  const p = new URLSearchParams();
  for (const key of ['q', 'category', 'condition', 'min', 'max', 'sort']) {
    if (filters[key] !== undefined && filters[key] !== '' && filters[key] !== null) p.set(key, filters[key]);
  }
  for (const key of Object.keys(filters.attrs ?? {}).sort()) {
    if (filters.attrs[key]) p.set(`f_${key}`, filters.attrs[key]);
  }
  return p.toString();
}
