import { useId } from 'react';
import Icon from './ui/Icon.jsx';
import { parseNaira } from '../lib/money.js';

// Sizes, colours or any other choice a listing comes in, each with its own
// stock and, if it needs one, its own price.

export const MAX_OPTIONS = 30;
const MAX_PRICE = 9_999_999_999;
const LABELS = ['Size', 'Colour', 'Storage', 'Style'];

let made = 0;
export const newOption = () => ({ key: `new-${(made += 1)}`, id: null, name: '', quantity: '1', price: '' });

// As the form keeps them, from a saved listing.
export const optionsToForm = (variants) =>
  [...(variants ?? [])]
    .sort((a, b) => a.number - b.number)
    .map((v) => ({ key: v.id, id: v.id, name: v.name, quantity: String(v.quantity), had: v.quantity, price: v.price == null ? '' : String(Number(v.price)) }));

// What is wrong with them, in words, or null.
export function optionsProblem(options) {
  const names = options.map((o) => o.name.trim().toLowerCase());
  for (const [i, o] of options.entries()) {
    const name = o.name.trim();
    if (!name) return 'Give each option a name, e.g. Large.';
    if (names.indexOf(names[i]) !== i) return `“${name}” is there twice.`;
    if (!/^\d{1,4}$/.test(o.quantity.trim())) return `Enter how many “${name}” you have, e.g. 3.`;
    if (o.price.trim() && parseNaira(o.price, MAX_PRICE) == null) return `Check the price for “${name}”.`;
  }
  return null;
}

// As the Worker takes them. Stock only goes when it was changed here, with
// what it was: one may have sold while this was open.
export const optionsToSave = (options) =>
  options.map((o) => ({
    ...(o.id ? { id: o.id } : {}),
    name: o.name.trim(),
    price: o.price.trim() ? parseNaira(o.price, MAX_PRICE) : null,
    ...(!o.id || Number(o.quantity) !== o.had ? { quantity: Number(o.quantity), ...(o.id ? { expect: o.had } : {}) } : {}),
  }));

export default function OptionsEditor({ label, options, onLabel, onChange }) {
  const list = useId();
  const set = (key, patch) => onChange(options.map((o) => (o.key === key ? { ...o, ...patch } : o)));
  return (
    <fieldset className="mt-3 rounded-lg border border-line p-3">
      <legend className="px-1 text-xs font-medium text-muted">Options</legend>
      <label className="block">
        <span className="mb-1 block text-xs text-muted">What do they differ by?</span>
        <input
          value={label}
          maxLength={30}
          list={list}
          onChange={(e) => onLabel(e.target.value)}
          placeholder="Size"
          className={INPUT}
        />
        <datalist id={list}>
          {LABELS.map((l) => (
            <option key={l} value={l} />
          ))}
        </datalist>
      </label>

      <div className="mt-3 grid grid-cols-[1fr_4rem_6rem_1.75rem] gap-2 text-[11px] text-muted" aria-hidden="true">
        <span>{label.trim() || 'Option'}</span>
        <span>Stock</span>
        <span>Price, if different</span>
      </div>
      {options.map((o, i) => {
        const name = o.name.trim() || `option ${i + 1}`;
        return (
          <div key={o.key} className="mt-1.5 grid grid-cols-[1fr_4rem_6rem_1.75rem] items-center gap-2">
            <input
              value={o.name}
              maxLength={60}
              aria-label={`Name of option ${i + 1}`}
              placeholder="Large"
              onChange={(e) => set(o.key, { name: e.target.value })}
              className={INPUT}
            />
            <input
              value={o.quantity}
              maxLength={4}
              inputMode="numeric"
              aria-label={`Stock of ${name}`}
              onChange={(e) => set(o.key, { quantity: e.target.value })}
              className={INPUT}
            />
            <input
              value={o.price}
              inputMode="decimal"
              aria-label={`Price of ${name}, if different`}
              placeholder="Same"
              onChange={(e) => set(o.key, { price: e.target.value })}
              className={INPUT}
            />
            <button
              type="button"
              onClick={() => onChange(options.filter((x) => x.key !== o.key))}
              className="grid h-7 w-7 place-items-center rounded-full text-muted hover:bg-surface-2 hover:text-red"
            >
              <span className="sr-only">Remove {name}</span>
              <span aria-hidden="true">×</span>
            </button>
          </div>
        );
      })}
      {options.length < MAX_OPTIONS ? (
        <button
          type="button"
          onClick={() => onChange([...options, newOption()])}
          className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-green"
        >
          <Icon name="plus" className="h-3.5 w-3.5" />
          Add another
        </button>
      ) : null}
      <p className="mt-2 text-[11px] text-muted">Buyers pick one before they pay, and its stock goes down by one.</p>
    </fieldset>
  );
}

const INPUT = 'w-full min-w-0 rounded-lg border border-line bg-surface px-2.5 py-2 text-sm outline-none focus:border-green/40';
