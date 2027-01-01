// Listing templates: what a kind of listing asks for, and checking an answer.
//
// Shared by the Worker, which decides, and the dashboard, which uses the same
// rules to say so before anything is sent. Fields live in
// listing_template_versions.fields (migration 0056):
//
//   { key, label, type, required, options?, unit?, help?, min?, max?, plain?, private? }
//
//   plain     a number shown without thousands commas (a year)
//   private   only the store's team sees it, never a buyer

export const FIELD_TYPES = {
  text: 'Short text',
  long_text: 'Long text',
  number: 'Number',
  currency: 'Money (₦)',
  date: 'Date',
  select: 'Choose one',
  multiselect: 'Choose several',
  boolean: 'Yes or no',
  image: 'Extra photo',
  video: 'Video',
};
export const MAX_FIELDS = 40;
const MAX_TEXT = 200;
const MAX_LONG_TEXT = 2000;
const MAX_OPTIONS = 60;

const hasOptions = (type) => type === 'select' || type === 'multiselect';
const squash = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

// "Number of bedrooms" → "number_of_bedrooms"
export function keyFor(label, taken = []) {
  const base =
    squash(label).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36) || 'field';
  let key = /^[a-z]/.test(base) ? base : `f_${base}`;
  for (let i = 2; taken.includes(key); i += 1) key = `${base}_${i}`;
  return key;
}

// An admin's template, cleaned up: { template } to store, or { error }.
export function checkTemplate(input) {
  const name = squash(input?.name);
  if (name.length < 2 || name.length > 60) return { error: 'Give the template a name, up to 60 letters.' };
  if (!Array.isArray(input.fields)) return { error: 'The fields are missing.' };
  if (input.fields.length > MAX_FIELDS) return { error: `A template can have up to ${MAX_FIELDS} fields.` };

  const fields = [];
  for (const raw of input.fields) {
    const label = squash(raw?.label);
    if (!label || label.length > 60) return { error: 'Every field needs a name, up to 60 letters.' };
    if (!Object.hasOwn(FIELD_TYPES, raw.type)) return { error: `Pick what kind of answer “${label}” takes.` };
    const taken = fields.map((f) => f.key);
    // A field keeps the key it was made with, so renaming it doesn't lose the
    // answers already given.
    const key = /^[a-z][a-z0-9_]{0,40}$/.test(raw.key ?? '') ? raw.key : keyFor(label, [...taken, ...input.fields.map((f) => f?.key)]);
    if (taken.includes(key) || fields.some((f) => f.label.toLowerCase() === label.toLowerCase())) {
      return { error: `There are two fields called “${label}”.` };
    }

    const field = { key, label, type: raw.type, required: raw.required === true };
    if (hasOptions(raw.type)) {
      const options = [...new Set((raw.options ?? []).map(squash).filter(Boolean))];
      if (options.length < 2) return { error: `“${label}” needs at least two choices.` };
      if (options.length > MAX_OPTIONS || options.some((o) => o.length > 80)) return { error: `“${label}” has too many choices, or one is too long.` };
      field.options = options;
    }
    if (raw.type === 'number') {
      if (squash(raw.unit)) field.unit = squash(raw.unit).slice(0, 12);
      for (const edge of ['min', 'max']) {
        if (raw[edge] == null || raw[edge] === '') continue;
        if (!Number.isFinite(Number(raw[edge]))) return { error: `The smallest and largest for “${label}” must be numbers.` };
        field[edge] = Number(raw[edge]);
      }
      if (field.min > field.max) return { error: `“${label}”: the smallest is bigger than the largest.` };
      if (raw.plain === true) field.plain = true;
    }
    if (squash(raw.help)) field.help = squash(raw.help).slice(0, 120);
    if (raw.private === true) field.private = true;
    fields.push(field);
  }

  return {
    template: {
      name,
      uses_condition: input.uses_condition === true,
      title_example: squash(input.title_example).slice(0, 80) || null,
      active: input.active !== false,
      fields,
    },
  };
}

// One answer, as it is stored. undefined for nothing given; throws with why it
// doesn't fit.
function clean(field, value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return undefined;
  switch (field.type) {
    case 'text':
    case 'long_text': {
      const text = field.type === 'text' ? squash(value) : String(value).trim();
      if (text.length > (field.type === 'text' ? MAX_TEXT : MAX_LONG_TEXT)) throw new Error('is too long');
      return text || undefined;
    }
    case 'number':
    case 'currency': {
      const n = Number(typeof value === 'string' ? value.replace(/[,₦\s]/g, '') : value);
      if (!Number.isFinite(n)) throw new Error('must be a number');
      if (field.type === 'currency' && n < 0) throw new Error("can't be less than 0");
      if (field.min != null && n < field.min) throw new Error(`can't be less than ${field.min}`);
      if (field.max != null && n > field.max) throw new Error(`can't be more than ${field.max}`);
      return n;
    }
    case 'date': {
      const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
      // 31 February parses, as 3 March.
      if (!at || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value) throw new Error('must be a date');
      return value;
    }
    case 'select':
      if (!field.options.includes(value)) throw new Error('must be one of the choices');
      return value;
    case 'multiselect': {
      const picked = Array.isArray(value) ? value : [value];
      if (picked.some((v) => !field.options.includes(v))) throw new Error('must be from the choices');
      return field.options.filter((o) => picked.includes(o));
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error('must be yes or no');
      return value;
    case 'image':
    case 'video':
      if (typeof value !== 'string' || value.length > 300) throw new Error(`must be a ${field.type === 'image' ? 'photo' : 'video'}`);
      return value;
    default:
      throw new Error("can't be filled in here");
  }
}

// { attributes, problems: [{ key, message }] }. Answers to fields the template
// doesn't have are dropped.
export function checkAttributes(fields, values) {
  const attributes = {};
  const problems = [];
  for (const field of fields ?? []) {
    try {
      const value = clean(field, values?.[field.key]);
      if (value !== undefined) attributes[field.key] = value;
      else if (field.required) problems.push({ key: field.key, message: `Fill in “${field.label}”.` });
    } catch (err) {
      problems.push({ key: field.key, message: `“${field.label}” ${err.message}.` });
    }
  }
  return { attributes, problems };
}

// An answer in words, for a product page or a caption. Photos and videos
// are left to the page that can show them.
export function showAttribute(field, value) {
  if (value == null || value === '') return null;
  switch (field.type) {
    case 'number':
      return `${field.plain ? value : Number(value).toLocaleString('en-NG')}${field.unit ? ` ${field.unit}` : ''}`;
    case 'currency':
      return `₦${Number(value).toLocaleString('en-NG')}`;
    case 'date':
      return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    case 'multiselect':
      return Array.isArray(value) ? value.join(', ') : null;
    case 'boolean':
      return value ? 'Yes' : 'No';
    case 'image':
    case 'video':
      return null;
    default:
      return String(value);
  }
}
