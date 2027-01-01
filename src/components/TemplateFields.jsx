import { useState } from 'react';
import { imageUrl, videoUrl } from '../lib/images.js';
import { formatNaira, parseNaira } from '../lib/money.js';
import { uploadListingPhoto, uploadListingVideo } from '../lib/uploads.js';
import { Field, INPUT } from './ListingEditor.jsx';

// The fields a kind of listing asks for (its template), as form controls.
// What counts as a good answer is shared/templates.js, which the Worker uses
// too; this only collects them.
export default function TemplateFields({ tenantId, fields, values, onChange }) {
  return fields.map((f) => {
    const label = `${f.label}${f.unit ? ` (${f.unit})` : ''}${f.required ? '' : ' (optional)'}`;
    const hint = [f.help, f.private ? 'Only your team sees this.' : null].filter(Boolean).join(' ') || null;
    const value = values[f.key];
    const set = (v) => onChange(f.key, v);

    // Several controls, or a button: a <label> around them would pass every
    // tap to the first.
    if (['multiselect', 'image', 'video'].includes(f.type)) {
      return (
        <div key={f.key} className="mt-3">
          <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
          {f.type !== 'multiselect' ? (
            <MediaPicker kind={f.type} tenantId={tenantId} value={value} onChange={set} name={f.label} />
          ) : (
            <div className="flex flex-wrap gap-2">
              {f.options.map((o) => {
                const on = (value ?? []).includes(o);
                return (
                  <button
                    key={o}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set(on ? value.filter((v) => v !== o) : [...(value ?? []), o])}
                    className={`rounded-pill border px-3 py-1.5 text-xs font-medium ${
                      on ? 'border-green bg-green-lt text-green' : 'border-line text-ink'
                    }`}
                  >
                    {o}
                  </button>
                );
              })}
            </div>
          )}
          {hint ? <span className="mt-1 block text-[11px] text-muted">{hint}</span> : null}
        </div>
      );
    }

    return (
      <Field key={f.key} label={label} hint={f.type === 'currency' ? <Naira value={value} hint={hint} /> : hint}>
        <Control field={f} value={value} set={set} />
      </Field>
    );
  });
}

function Control({ field, value, set }) {
  switch (field.type) {
    case 'long_text':
      return <textarea rows={3} maxLength={2000} value={value ?? ''} onChange={(e) => set(e.target.value)} className={INPUT} />;
    case 'number':
      return <input inputMode="decimal" value={value ?? ''} onChange={(e) => set(e.target.value)} className={INPUT} />;
    case 'currency':
      return <Money value={value} set={set} />;
    case 'date':
      return <input type="date" value={value ?? ''} onChange={(e) => set(e.target.value)} className={INPUT} />;
    case 'select':
      return (
        <select value={value ?? ''} onChange={(e) => set(e.target.value)} className={INPUT}>
          <option value="">Choose…</option>
          {/* A choice since taken off the template has to be picked again. */}
          {field.options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      );
    case 'boolean':
      return (
        <select
          value={value == null ? '' : String(value)}
          onChange={(e) => set(e.target.value === '' ? null : e.target.value === 'true')}
          className={INPUT}
        >
          <option value="">Choose…</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      );
    default:
      return <input type="text" maxLength={200} value={value ?? ''} onChange={(e) => set(e.target.value)} className={INPUT} />;
  }
}

// Typed the way a price is ("2.5m"), kept as a number once it reads as one.
function Money({ value, set }) {
  const [typed, setTyped] = useState(value == null ? '' : String(value));
  return (
    <input
      inputMode="decimal"
      value={typed}
      onChange={(e) => {
        setTyped(e.target.value);
        set(parseNaira(e.target.value, 9_999_999_999) ?? e.target.value);
      }}
      className={INPUT}
    />
  );
}

const Naira = ({ value, hint }) => (typeof value === 'number' ? formatNaira(value) : hint ?? 'e.g. 35000 or 35k');

// One photo, or one video.
export function MediaPicker({ kind, tenantId, value, onChange, name }) {
  const video = kind === 'video';
  const [state, setState] = useState(null);

  async function pick(file) {
    if (!file) return;
    setState('Uploading…');
    try {
      onChange(await (video ? uploadListingVideo : uploadListingPhoto)(tenantId, file));
      setState(null);
    } catch (err) {
      setState(err?.message ?? `That ${video ? 'video' : 'photo'} could not be uploaded.`);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      {value && video ? <video src={videoUrl(value)} aria-label={name} controls preload="metadata" playsInline className="h-28 w-40 rounded-lg bg-ink" /> : null}
      {value && !video ? <img src={imageUrl(value)} alt={name} className="h-14 w-14 rounded-lg bg-surface-2 object-cover" /> : null}
      <label className="cursor-pointer rounded-pill border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-2">
        {value ? 'Change' : video ? 'Add video' : 'Add photo'}
        <input type="file" accept={video ? 'video/*' : 'image/*'} className="sr-only" onChange={(e) => pick(e.target.files?.[0])} />
      </label>
      {value ? (
        <button type="button" onClick={() => onChange(null)} className="text-xs text-red">
          Remove
        </button>
      ) : null}
      {state ? <span className="text-[11px] text-muted">{state}</span> : null}
    </div>
  );
}
