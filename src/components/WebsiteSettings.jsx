import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Field, INPUT } from './ListingEditor.jsx';
import { useToast } from '../lib/ToastContext.jsx';
import { keys } from '../lib/queryKeys.js';
import { fetchWebsiteOptions, saveWebsite } from '../lib/websites.js';

// Where listings go on one website: a shop's category, or a WordPress site's
// kind of page and the field its theme shows the price from.
export default function WebsiteSettings({ tenantId, site, onSaved }) {
  const toast = useToast();
  const now = site.settings;
  const [form, setForm] = useState({ category: now.category ?? '', price_field: now.price_field?.key ?? '' });
  useEffect(() => setForm({ category: now.category ?? '', price_field: now.price_field?.key ?? '' }), [now.category, now.price_field?.key]);
  const type = now.type ?? 'posts';

  const { data, error } = useQuery({
    queryKey: keys.websiteOptions(tenantId, site.id, type),
    queryFn: () => fetchWebsiteOptions(tenantId, site.id),
    staleTime: 60_000,
  });

  const save = useMutation({
    mutationFn: (body) => saveWebsite(tenantId, { id: site.id, ...body }),
    onError: (e) => toast(e.message, 'error'),
  });

  if (error) return <p role="alert" className="mt-4 text-sm text-red">{error.message}</p>;
  if (!data) return <div className="mt-4 h-24 animate-pulse rounded-lg bg-surface-2" />;

  const fields = data.price_fields ?? [];
  return (
    <form
      className="mt-4 rounded-lg border border-line p-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(
          {
            category: form.category ? Number(form.category) : null,
            ...(site.kind === 'wordpress' ? { price_field: fields.find((f) => f.key === form.price_field) ?? null } : {}),
          },
          { onSuccess: () => { toast('Saved. It’s used the next time a listing is sent.', 'success'); onSaved(); } }
        );
      }}
    >
      {data.types ? (
        <Field label="What should each listing be on your website?" hint="Pick this before you send listings.">
          {/* Saved at once: the fields below belong to it. */}
          <select value={type} disabled={save.isPending} onChange={(e) => save.mutate({ type: e.target.value }, { onSuccess: onSaved })} className={INPUT}>
            {data.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </Field>
      ) : null}
      {data.categories?.length ? (
        <Field label="Put new ones in">
          <select value={form.category} onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))} className={INPUT}>
            <option value="">No category</option>
            {data.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
      ) : null}
      {fields.length ? (
        <Field label="The field your website shows the price from" hint="Leave it if you’re not sure. The price is always written on the page too.">
          <select value={form.price_field} onChange={(e) => setForm((f) => ({ ...f, price_field: e.target.value }))} className={INPUT}>
            <option value="">None</option>
            {fields.map((f) => <option key={f.key} value={f.key}>{f.key}</option>)}
          </select>
        </Field>
      ) : null}
      <button type="submit" disabled={save.isPending} className="mt-3 rounded-pill bg-green px-5 py-2 text-sm font-semibold text-white disabled:opacity-50">
        {save.isPending ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
