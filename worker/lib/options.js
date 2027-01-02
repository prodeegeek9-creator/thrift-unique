import { formatNaira } from './bot.js';

// A listing's options (sizes, colours), in words. Pure, like lib/bot.js.
//
// An option is { id, number, name, price, quantity }: its number is given once
// and never reused, so "ABC123-2" always means the same one; a null price is
// the listing's own.

export const priceOfOption = (product, option) => Number(option?.price ?? product.price);

// What was bought, in words: "Ankara gown (Large)". For an order, or anything
// else that keeps its option's name.
export const itemName = (title, { variant_name: option } = {}) => (option ? `${title} (${option})` : title);

const plain = (v) => String(v ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Options called "40", "41", "42" can't also be picked by their place in a
// list: "40" has to mean the size.
export const pickedByName = (options) => options.some((o) => /^\d+$/.test(plain(o.name)));

// The option some words mean, or null. "-2" is always the number in a code;
// a bare "2" is a name if one is called that. `loose` also takes a name found
// inside a longer phrase, when only one fits.
export function findOption(options, text, { loose = false } = {}) {
  const said = String(text ?? '').trim();
  const code = /^[-#]\s*(\d+)$/.exec(said);
  if (code) return options.find((o) => o.number === Number(code[1])) ?? null;
  const words = plain(said);
  if (!words) return null;
  const exact = options.find((o) => plain(o.name) === words);
  if (exact) return exact;
  if (/^\d+$/.test(words)) return pickedByName(options) ? null : options.find((o) => o.number === Number(words)) ?? null;
  if (!loose) return null;
  const inside = options.filter((o) => ` ${words} `.includes(` ${plain(o.name)} `));
  // "Extra large" is in there, and so is "large".
  const longest = Math.max(0, ...inside.map((o) => plain(o.name).length));
  const best = inside.filter((o) => plain(o.name).length === longest);
  return best.length === 1 ? best[0] : null;
}

// One line each, and how to answer. `price` for a buyer, `stock` for the store.
export function optionLines(product, options, { stock = false } = {}) {
  const byName = pickedByName(options);
  return options
    .map((o) => `${byName ? '•' : o.number} ${o.name}: ${stock ? `${o.quantity} in stock` : formatNaira(priceOfOption(product, o))}`)
    .join('\n');
}

export const howToPick = (product, options) =>
  pickedByName(options) ? `Reply with the ${(product.variant_label ?? 'option').toLowerCase()}` : 'Reply with the number';
