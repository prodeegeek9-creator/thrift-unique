import { checkAttributes } from './templates.js';

// A spreadsheet of listings: reading the file, matching its columns, and
// turning a row into a listing. The dashboard uses it for the preview and the
// Worker for the import itself, so what was shown is what happens.

export const MAX_ROWS = 300;
export const MAX_PHOTOS = 4;
const MAX_PRICE = 9_999_999_999;
const MAX_TITLE = 120;

// What a column can be, besides the template's own fields ("field:<key>").
export const COLUMNS = [
  { id: 'title', label: 'Item name', words: ['name', 'title', 'item', 'item name', 'product', 'product name'] },
  { id: 'price', label: 'Price', words: ['price', 'amount', 'cost', 'selling price', 'price naira', 'price ngn', 'regular price'] },
  { id: 'description', label: 'Description', words: ['description', 'details', 'about', 'note', 'notes', 'short description'] },
  { id: 'quantity', label: 'How many', words: ['quantity', 'qty', 'stock', 'how many', 'number available', 'units'] },
  { id: 'condition', label: 'Condition', words: ['condition', 'state'] },
  { id: 'photos', label: 'Photo links', words: ['photo', 'photos', 'image', 'images', 'picture', 'pictures', 'photo link', 'photo links', 'image url', 'photo url', 'image link'] },
];

const squash = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const plain = (v) => squash(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// A CSV file as rows of text. Quoted cells may hold commas, quotes and line
// breaks; Excel in some countries writes semicolons, and a paste has tabs.
export function parseCsv(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const head = src.slice(0, src.search(/\r|\n|$/));
  const count = (c) => head.split(c).length;
  const sep = [',', ';', '\t'].reduce((a, b) => (count(b) > count(a) ? b : a));
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && !cell.trim()) {
      cell = '';
      quoted = true;
    } else if (c === sep) endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i += 1;
      endRow();
    } else cell += c;
  }
  if (cell || row.length) endRow();
  return rows;
}

// Which column is which, guessed from the headings: ['title', null, 'price'].
export function guessColumns(headings, fields = []) {
  const taken = new Set();
  return headings.map((h) => {
    const said = plain(h);
    const hit =
      fields.find((f) => plain(f.label) === said || plain(f.key) === said) ?? null;
    const id = hit ? `field:${hit.key}` : COLUMNS.find((c) => c.words.includes(said))?.id ?? null;
    if (!id || taken.has(id)) return null;
    taken.add(id);
    return id;
  });
}

// "35,000", "₦35k", "1.5m"
export function readPrice(value) {
  const m = /^(\d+(?:\.\d+)?)([km])?$/.exec(String(value ?? '').toLowerCase().replace(/ngn|naira|[₦,\s]/g, ''));
  if (!m) return null;
  const n = Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2]] ?? 1) * 100) / 100;
  return n > 0 && n <= MAX_PRICE ? n : null;
}

const CONDITIONS = { 'brand new': 'brand_new', new: 'brand_new', excellent: 'excellent', 'like new': 'excellent', good: 'good', fair: 'fair', used: 'fair' };

// A cell as the template's field takes it.
function readField(field, value) {
  const said = squash(value);
  const option = (v) => field.options?.find((o) => o.toLowerCase() === squash(v).toLowerCase()) ?? squash(v);
  switch (field.type) {
    case 'select':
      return option(said);
    case 'multiselect':
      return said.split(/[,;|]/).filter((v) => v.trim()).map(option);
    case 'boolean':
      return /^(yes|y|true|1)$/i.test(said) ? true : /^(no|n|false|0)$/i.test(said) ? false : said;
    case 'currency':
      return readPrice(said) ?? said;
    case 'date': {
      // 31/12/2026, as dates are written here.
      const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(said);
      return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : said;
    }
    default:
      return String(value ?? '').trim();
  }
}

const isLink = (v) => {
  try {
    return new URL(v).protocol === 'https:' && v.length <= 1000;
  } catch {
    return false;
  }
};

// One row, given as { title, price, 'field:make': … } in the file's own words.
// → { fields, photos, problems }, or null for one with no name, which can't be
// imported at all. With problems, or no photo, it is saved as a draft.
export function readRow(cells, template = null) {
  const problems = [];
  const title = squash(cells.title).slice(0, MAX_TITLE);
  if (!title) return null;

  const price = readPrice(cells.price);
  if (price == null) problems.push(squash(cells.price) ? `“${squash(cells.price).slice(0, 20)}” isn't a price.` : 'Add the price.');

  let quantity = 1;
  if (squash(cells.quantity)) {
    const n = Number(squash(cells.quantity).replace(/,/g, ''));
    if (Number.isInteger(n) && n >= 1 && n <= 9999) quantity = n;
    else problems.push(`“${squash(cells.quantity).slice(0, 20)}” isn't a number in stock.`);
  }

  let condition = null;
  if (template ? template.uses_condition : true) {
    condition = CONDITIONS[plain(cells.condition)] ?? null;
    if (!condition) problems.push('Pick the condition.');
  }

  const given = {};
  for (const f of template?.fields ?? []) {
    const cell = cells[`field:${f.key}`];
    if (squash(cell) && !['image', 'video'].includes(f.type)) given[f.key] = readField(f, cell);
  }
  const checked = checkAttributes(template?.fields ?? [], given);
  problems.push(...checked.problems.map((p) => p.message));

  const links = squash(cells.photos).split(/[\s,;|]+/).filter(Boolean);
  const photos = links.filter(isLink).slice(0, MAX_PHOTOS);
  if (!photos.length) problems.push(links.length ? 'The photo links must start with https://.' : 'Add a photo.');

  return {
    fields: {
      title,
      description: String(cells.description ?? '').trim().slice(0, 2000) || null,
      price: price ?? 0,
      condition,
      quantity_available: quantity,
      template_id: template?.id ?? null,
      template_version: template?.version ?? null,
      attributes: checked.attributes,
    },
    photos,
    problems,
  };
}
