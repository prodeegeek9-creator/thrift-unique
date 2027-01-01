import { formatNaira } from '../lib/money.js';

// Which size or colour a buyer wants, on an item's page.
// options: [{ number, name, price, available }]
export default function VariantPicker({ label, options, value, onChange }) {
  const prices = new Set(options.map((o) => Number(o.price)));
  return (
    <fieldset className="mt-4">
      <legend className="text-sm font-medium text-ink">{label}</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {options.map((o) => (
          <label
            key={o.number}
            className={`rounded-pill border px-3.5 py-2 text-sm focus-within:ring-2 focus-within:ring-green/40 ${
              !o.available
                ? 'border-line text-muted line-through opacity-60'
                : value === o.number
                  ? 'border-green bg-green-lt font-semibold text-green'
                  : 'cursor-pointer border-line text-ink'
            }`}
          >
            <input
              type="radio"
              name="option"
              className="sr-only"
              checked={value === o.number}
              disabled={!o.available}
              onChange={() => onChange(o.number)}
            />
            {o.name}
            {prices.size > 1 ? <span className="ml-1 text-xs font-normal">{formatNaira(o.price)}</span> : null}
            {o.available ? null : <span className="sr-only"> (sold out)</span>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
