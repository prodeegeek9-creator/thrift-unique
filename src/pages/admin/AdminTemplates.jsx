import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { fetchTemplates, saveTemplate } from '../../lib/admin.js';
import { FIELD_TYPES } from '../../../shared/templates.js';
import { Box, Check, FIELD, SaveRow } from './form.jsx';

// What each kind of listing asks for. Editing one doesn't touch listings
// already up: each keeps the fields it was saved with until it is edited.
export default function AdminTemplates({ operator }) {
  const isOwner = operator?.level === 'owner';
  const qc = useQueryClient();
  const toast = useToast();
  // null: none open. 'new', or the id of the one being edited.
  const [editing, setEditing] = useState(null);
  const { data, isLoading, error } = useQuery({ queryKey: ['admin', 'templates'], queryFn: fetchTemplates });

  const save = useMutation({
    mutationFn: saveTemplate,
    onSuccess: () => {
      setEditing(null);
      qc.invalidateQueries({ queryKey: ['admin', 'templates'] });
      qc.invalidateQueries({ queryKey: ['admin', 'audit'] });
      toast('Saved. Sellers see it the next time they add an item.', 'success');
    },
    onError: (e) => toast(e.message, 'error'),
  });

  if (isLoading) return <LoadingRows rows={5} />;
  if (error) return <p className="card p-4 text-sm text-red">{error.message}</p>;

  const form = (item) => (
    <TemplateForm item={item} busy={save.isPending} onCancel={() => setEditing(null)} onSave={(body) => save.mutate(body)} />
  );

  return (
    <>
      <PageHeader
        title="Listing templates"
        subtitle={isOwner ? 'What sellers are asked for each kind of item.' : 'Only owners can change these.'}
      />
      <div className="space-y-3">
        {data.map((t) =>
          editing === t.id ? (
            <div key={t.id}>{form(t)}</div>
          ) : (
            <section key={t.id} className="card p-4">
              <div className="flex items-center gap-2">
                <h3 className="font-display text-base font-semibold text-ink">{t.name}</h3>
                {t.active ? null : (
                  <span className="rounded-pill bg-surface-2 px-2 py-0.5 text-[10px] font-semibold text-muted">Switched off</span>
                )}
                {isOwner ? (
                  <button type="button" onClick={() => setEditing(t.id)} className="ml-auto text-xs font-semibold text-green">
                    Edit<span className="sr-only"> {t.name}</span>
                  </button>
                ) : null}
              </div>
              <p className="mt-1 text-[13px] text-text">
                Name, price, photos, description{t.uses_condition ? ', condition' : ''}
                {t.fields.map((f) => `, ${f.label.toLowerCase()}`).join('')}
              </p>
            </section>
          )
        )}
        {!isOwner ? null : editing === 'new' ? (
          form(null)
        ) : (
          <button
            type="button"
            onClick={() => setEditing('new')}
            className="w-full rounded-card border border-dashed border-line py-3 text-sm font-medium text-muted hover:text-ink"
          >
            + New template
          </button>
        )}
      </div>
    </>
  );
}

const blank = () => ({ id: crypto.randomUUID(), label: '', type: 'text', required: false, options: '' });

function TemplateForm({ item, busy, onCancel, onSave }) {
  const [f, setF] = useState({
    name: item?.name ?? '',
    title_example: item?.title_example ?? '',
    uses_condition: item?.uses_condition ?? false,
    active: item?.active ?? true,
  });
  // `id` is only for React; options are edited one per line.
  const [fields, setFields] = useState(() =>
    item ? item.fields.map((x) => ({ ...x, id: x.key, options: (x.options ?? []).join('\n') })) : [blank()]
  );
  const change = (id, patch) => setFields((all) => all.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const move = (i, by) =>
    setFields((all) => {
      const next = [...all];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ ...f, id: item?.id, fields: fields.map(({ id, options, ...x }) => ({ ...x, options: options.split('\n') })) });
      }}
      className="card p-4 ring-2 ring-gold"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Box label="Name">
          <input required maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Cars" className={FIELD} />
        </Box>
        <Box label="Example item name" hint="Shown greyed out where the seller types the name.">
          <input
            maxLength={80}
            value={f.title_example}
            onChange={(e) => setF({ ...f, title_example: e.target.value })}
            placeholder="Toyota Corolla 2015"
            className={FIELD}
          />
        </Box>
      </div>
      <div className="mt-3 space-y-2">
        <Check
          checked={f.uses_condition}
          onChange={(uses_condition) => setF({ ...f, uses_condition })}
          label="Ask for the condition (Brand new, Excellent, Good, Fair)"
        />
        <Check checked={f.active} onChange={(active) => setF({ ...f, active })} label="Sellers can pick this template" />
      </div>

      <p className="mt-5 text-xs font-medium text-muted">Fields</p>
      <p className="text-[11px] text-muted">Every listing also has a name, price, photos, stock and description.</p>
      <ol className="mt-2 space-y-3">
        {fields.map((x, i) => (
          <li key={x.id} className="rounded-lg border border-line p-3">
            <div className="grid grid-cols-2 gap-2">
              <input
                required
                maxLength={60}
                aria-label="Field name"
                value={x.label}
                onChange={(e) => change(x.id, { label: e.target.value })}
                placeholder="Mileage"
                className={FIELD}
              />
              <select aria-label="Kind of answer" value={x.type} onChange={(e) => change(x.id, { type: e.target.value })} className={FIELD}>
                {Object.entries(FIELD_TYPES).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            {x.type === 'select' || x.type === 'multiselect' ? (
              <Box label="Choices" hint="One per line.">
                <textarea rows={4} value={x.options} onChange={(e) => change(x.id, { options: e.target.value })} className={FIELD} />
              </Box>
            ) : null}
            {x.type === 'number' ? (
              <div className="grid grid-cols-3 gap-2">
                {[['unit', 'Unit', 'km'], ['min', 'Smallest', ''], ['max', 'Largest', '']].map(([key, label, placeholder]) => (
                  <Box key={key} label={label}>
                    <input value={x[key] ?? ''} placeholder={placeholder} onChange={(e) => change(x.id, { [key]: e.target.value })} className={FIELD} />
                  </Box>
                ))}
              </div>
            ) : null}
            <Box label="Hint for the seller (optional)">
              <input maxLength={120} value={x.help ?? ''} onChange={(e) => change(x.id, { help: e.target.value })} className={FIELD} />
            </Box>
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
              <Check checked={x.required} onChange={(required) => change(x.id, { required })} label="Required" />
              <Check checked={Boolean(x.private)} onChange={(v) => change(x.id, { private: v })} label="Hide from buyers" />
              {x.type === 'number' ? (
                <Check checked={Boolean(x.plain)} onChange={(plain) => change(x.id, { plain })} label="No commas (a year)" />
              ) : null}
            </div>
            <div className="mt-3 flex gap-4 text-xs font-medium text-muted">
              <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="hover:text-ink disabled:opacity-40">
                Move up
              </button>
              <button type="button" disabled={i === fields.length - 1} onClick={() => move(i, 1)} className="hover:text-ink disabled:opacity-40">
                Move down
              </button>
              <button type="button" onClick={() => setFields((all) => all.filter((y) => y.id !== x.id))} className="ml-auto text-red">
                Remove
              </button>
            </div>
          </li>
        ))}
      </ol>
      <button type="button" onClick={() => setFields((all) => [...all, blank()])} className="mt-3 text-sm font-semibold text-green">
        + Add a field
      </button>
      <SaveRow busy={busy} onCancel={onCancel} />
    </form>
  );
}
