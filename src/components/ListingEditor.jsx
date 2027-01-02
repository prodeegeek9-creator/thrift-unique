import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Icon from './ui/Icon.jsx';
import { useToast } from '../lib/ToastContext.jsx';
import {
  archiveListing,
  fetchCategories,
  fetchLastTemplate,
  fetchListing,
  fetchTemplates,
  markSold,
  postListingToStatus,
  saveListing,
} from '../lib/products.js';
import { useTenant } from '../lib/TenantContext.jsx';
import { uploadListingPhoto } from '../lib/uploads.js';
import { imageUrl } from '../lib/images.js';
import { formatNaira, parseNaira } from '../lib/money.js';
import { keys, tenantScope } from '../lib/queryKeys.js';
import { createPaymentLink } from '../lib/checkout.js';
import { checkAttributes } from '../../shared/templates.js';
import OptionsEditor, { newOption, optionsProblem, optionsToForm, optionsToSave } from './OptionsEditor.jsx';
import { BackOnSale, StockHistory } from './StockPanel.jsx';
import TemplateFields, { MediaPicker } from './TemplateFields.jsx';

// Adding or editing a listing from the dashboard.
//
// WhatsApp stays the quick way in; this is for somebody at a desk, with the
// photos already on their laptop, or fixing a typo in a price.
//
// What it asks depends on the kind of item (its template, edited in the admin
// console): a car has a year and a mileage, a jacket has neither.

export const MAX_PHOTOS = 4;
// As much as products.price holds.
const MAX_PRICE = 9_999_999_999;

const CONDITIONS = [
  { value: 'brand_new', label: 'Brand new' },
  { value: 'excellent', label: 'Excellent' },
  { value: 'good', label: 'Good' },
  { value: 'fair', label: 'Fair' },
];

const EMPTY = {
  title: '',
  category: '',
  price: '',
  quantity: '1',
  condition: 'good',
  description: '',
  allowNegotiation: false,
  images: [],
  videos: [],
  templateId: null,
  attributes: {},
  optionLabel: 'Size',
  options: [],
  lowStockAt: '',
};

// listingId null → a new listing.
export default function ListingEditor({ tenantId, listingId = null, onClose }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { tenant } = useTenant();
  const fileInput = useRef(null);
  // Status posting needs a live store and its own WhatsApp linked.
  const canPost = tenant?.status === 'active' && tenant?.waha_status === 'WORKING';
  const [alsoPost, setAlsoPost] = useState(canPost);
  const [form, setForm] = useState(EMPTY);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState(null);
  // Which of a draft's two buttons was pressed.
  const publishing = useRef(false);

  const { data: existing, isLoading } = useQuery({
    queryKey: keys.listing(tenantId, listingId),
    queryFn: () => fetchListing(tenantId, listingId),
    enabled: Boolean(tenantId && listingId),
  });

  useEffect(() => {
    if (!existing) return;
    setForm({
      title: existing.title ?? '',
      category: existing.category ?? '',
      // A draft may have neither yet: 0 is how the table says so.
      price: Number(existing.price) ? String(Number(existing.price)) : '',
      quantity: String(existing.quantity_available ?? 1),
      condition: existing.condition ?? (existing.status === 'draft' ? '' : 'good'),
      description: existing.description ?? '',
      allowNegotiation: Boolean(existing.allow_negotiation),
      images: existing.images ?? [],
      videos: existing.videos ?? [],
      templateId: existing.template_id ?? null,
      attributes: existing.attributes ?? {},
      optionLabel: existing.variant_label ?? 'Size',
      options: optionsToForm(existing.variants),
      lowStockAt: existing.low_stock_at == null ? '' : String(existing.low_stock_at),
    });
  }, [existing]);

  const { data: templates } = useQuery({
    queryKey: keys.templates(tenantId),
    queryFn: fetchTemplates,
    enabled: Boolean(tenantId),
  });
  const { data: last, isFetched: lastKnown } = useQuery({
    queryKey: [...keys.templates(tenantId), 'last'],
    queryFn: () => fetchLastTemplate(tenantId),
    enabled: Boolean(tenantId && !listingId),
  });
  const { data: categories } = useQuery({
    queryKey: keys.categories(tenantId),
    queryFn: () => fetchCategories(tenantId),
    enabled: Boolean(tenantId),
  });
  // One switched off since is still offered on a listing that has it.
  const choices = (templates ?? []).filter((t) => t.active || t.id === existing?.template_id);
  const template = choices.find((t) => t.id === form.templateId) ?? null;

  // A new listing starts as the kind this store listed last.
  useEffect(() => {
    if (listingId || !templates || !lastKnown) return;
    const first = templates.find((t) => t.active && t.id === last) ?? templates.find((t) => t.active);
    setForm((f) => (f.templateId || !first ? f : { ...f, templateId: first.id }));
  }, [listingId, templates, last, lastKnown]);

  // Escape closes, as everywhere else a sheet like this appears.
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const done = (message) => {
    qc.invalidateQueries(tenantScope(tenantId));
    toast(message, 'success');
    onClose();
  };
  const failed = (err) => setError(err?.message ?? 'Something went wrong. Try again.');

  const save = useMutation({
    mutationFn: async () => {
      const fields = {
        title: form.title,
        category: form.category,
        price: parseNaira(form.price, MAX_PRICE) ?? lowestOption,
        condition: form.condition || null,
        description: form.description,
        images: form.images,
        videos: form.videos,
        template_id: template?.id ?? null,
        attributes: form.attributes,
        allow_negotiation: form.allowNegotiation,
        low_stock_at: form.lowStockAt.trim() === '' ? null : Number(form.lowStockAt),
        ...(form.options.length || existing?.variants?.length
          ? {
              variant_label: form.optionLabel,
              variants: optionsToSave(form.options),
              removed_variants: (existing?.variants ?? []).filter((v) => !form.options.some((o) => o.id === v.id)).map((v) => v.id),
            }
          : {}),
      };
      const quantity = Number(form.quantity);
      if (listingId) {
        await saveListing(tenantId, {
          id: listingId,
          ...fields,
          // Only when it was changed here, and from what: one may have sold
          // while this was open.
          ...(hasStock && !form.options.length && (quantity !== existing.quantity_available || existing.variants?.length)
            ? { quantity, expect_quantity: existing.quantity_available }
            : {}),
          ...(draft && publishing.current ? { publish: true, post_status: alsoPost && canPost } : {}),
        });
        return !draft ? 'Listing updated' : publishing.current ? 'Your listing is live' : 'Draft saved';
      }

      // The Status post goes out by itself after this, and is tried again if
      // WhatsApp refuses it; the listing's WhatsApp icon shows how it went.
      const saved = await saveListing(tenantId, { ...fields, quantity, post_status: alsoPost && canPost });
      return saved.posting ? 'Listing added. Posting it to your Status now' : 'Listing added';
    },
    onSuccess: (message) => done(message),
    onError: failed,
  });

  const post = useMutation({
    mutationFn: () => postListingToStatus(tenantId, listingId),
    onSuccess: () => {
      qc.invalidateQueries(tenantScope(tenantId));
      toast('Posted to your WhatsApp Status', 'success');
    },
    onError: failed,
  });

  const sold = useMutation({
    mutationFn: () => markSold(tenantId, listingId),
    onSuccess: () => done('Marked as sold'),
    onError: failed,
  });

  const remove = useMutation({
    mutationFn: () => archiveListing(tenantId, listingId),
    onSuccess: () => done('Taken off sale'),
    onError: failed,
  });

  async function addPhotos(files) {
    const room = MAX_PHOTOS - form.images.length;
    const picked = Array.from(files ?? []).slice(0, room);
    if (!picked.length) return;
    setError(null);
    setUploading((n) => n + picked.length);

    for (const file of picked) {
      try {
        const path = await uploadListingPhoto(tenantId, file);
        setForm((f) => ({ ...f, images: [...f.images, path].slice(0, MAX_PHOTOS) }));
      } catch (err) {
        setError(err?.message ?? 'That photo could not be uploaded.');
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  function submit(e) {
    e.preventDefault();
    setError(null);
    if (!form.title.trim()) return setError('Give the item a name.');
    if (price == null && (form.price.trim() || lowestOption == null)) return setError('Enter a price, e.g. 35000 or 35k.');
    if (hasStock && !form.options.length && !/^[1-9]\d{0,3}$/.test(form.quantity.trim())) return setError('Enter how many you have, e.g. 1.');
    const wrong = optionsProblem(form.options);
    if (wrong) return setError(wrong);
    if (form.lowStockAt.trim() && !/^\d{1,4}$/.test(form.lowStockAt.trim())) return setError('Enter the stock level to warn you at, e.g. 3.');
    if (!form.images.length) return setError('Add at least one photo.');
    if (usesCondition && !form.condition) return setError('Pick the condition.');
    if (uploading) return setError('Wait for the photos to finish uploading.');
    const problem = template ? checkAttributes(template.fields, form.attributes).problems[0] : null;
    if (problem) return setError(problem.message);
    save.mutate();
  }

  const busy = save.isPending || sold.isPending || remove.isPending || post.isPending;
  const price = parseNaira(form.price, MAX_PRICE);
  // With a price on every option, the listing needs none of its own.
  const ownPrices = form.options.map((o) => parseNaira(o.price, MAX_PRICE));
  const lowestOption = ownPrices.length && ownPrices.every((p) => p != null) ? Math.min(...ownPrices) : null;
  const usesCondition = !template || template.uses_condition;
  const live = existing?.status === 'active';
  const draft = existing?.status === 'draft';
  // A sold or removed listing has no stock to set.
  const hasStock = !listingId || live || draft;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 sm:items-center sm:p-4">
      <form
        onSubmit={submit}
        className="card max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-b-none p-5 sm:rounded-b-card"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-ink">
              {draft ? 'Finish this listing' : listingId ? 'Edit listing' : 'Add a product'}
            </h2>
            {listingId && existing?.public_code ? (
              <p className="mt-0.5 text-xs text-muted">Code {existing.public_code}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid h-8 w-8 place-items-center rounded-full text-muted hover:bg-surface-2 hover:text-ink"
          >
            <span className="sr-only">Close</span>
            <span aria-hidden="true" className="text-lg leading-none">×</span>
          </button>
        </div>

        {listingId && isLoading ? (
          <div className="mt-4 h-64 animate-pulse rounded-card bg-surface-2" />
        ) : (
          <>
            {['sold', 'archived'].includes(existing?.status) ? (
              <BackOnSale tenantId={tenantId} listing={existing} onDone={done} onError={failed} />
            ) : null}

            {choices.length > 1 ? (
              <Field label="What are you selling?">
                <select
                  value={form.templateId ?? ''}
                  onChange={(e) => setForm((f) => ({ ...f, templateId: e.target.value || null }))}
                  className={INPUT}
                >
                  {/* Listed on WhatsApp, or before there were kinds. */}
                  {form.templateId ? null : <option value="">Not set</option>}
                  {choices.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}

            <div className="mt-4">
              <span className="mb-1 block text-xs font-medium text-muted">
                Photos ({form.images.length}/{MAX_PHOTOS})
              </span>
              <div className="grid grid-cols-4 gap-2">
                {form.images.map((path, i) => (
                  <div key={path} className="relative">
                    <img
                      src={imageUrl(path)}
                      alt=""
                      className="aspect-square w-full rounded-lg bg-surface-2 object-cover"
                    />
                    {i === 0 ? (
                      <span className="absolute bottom-1 left-1 rounded bg-ink/70 px-1 text-[10px] text-white">
                        Cover
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() =>
                        setForm((f) => ({ ...f, images: f.images.filter((p) => p !== path) }))
                      }
                      className="absolute right-1 top-1 grid h-5 w-5 place-items-center rounded-full bg-ink/70 text-xs text-white"
                    >
                      <span className="sr-only">Remove photo</span>×
                    </button>
                  </div>
                ))}
                {Array.from({ length: uploading }).map((_, i) => (
                  <div key={`up-${i}`} className="aspect-square animate-pulse rounded-lg bg-surface-2" />
                ))}
                {form.images.length + uploading < MAX_PHOTOS ? (
                  <button
                    type="button"
                    onClick={() => fileInput.current?.click()}
                    className="grid aspect-square place-items-center rounded-lg border border-dashed border-line text-muted hover:border-green/40 hover:text-ink"
                  >
                    <span className="flex flex-col items-center gap-1 text-[11px]">
                      <Icon name="plus" className="h-5 w-5" />
                      Add
                    </span>
                  </button>
                ) : null}
              </div>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => {
                  addPhotos(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>

            <div className="mt-3">
              <span className="mb-1 block text-xs font-medium text-muted">Video (optional, up to 16 MB)</span>
              <MediaPicker
                kind="video"
                tenantId={tenantId}
                name="Video of the item"
                value={form.videos[0]}
                onChange={(path) => setForm((f) => ({ ...f, videos: path ? [path] : [] }))}
              />
            </div>

            <Field label="Item name">
              <input
                type="text"
                value={form.title}
                maxLength={120}
                onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                placeholder={template?.title_example ?? 'Brown leather jacket'}
                className={INPUT}
              />
            </Field>

            <Field label="Category (optional)" hint="Buyers use these to look through your store page.">
              <input
                type="text"
                list="store-categories"
                value={form.category}
                maxLength={40}
                onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
                placeholder="e.g. Jackets"
                className={INPUT}
              />
              <datalist id="store-categories">
                {(categories ?? []).map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </Field>

            <div className={usesCondition ? 'grid grid-cols-2 gap-3' : ''}>
              <Field label="Price" hint={price != null ? formatNaira(price) : lowestOption != null ? 'Each option has its own' : 'e.g. 35000 or 35k'}>
                <input
                  inputMode="decimal"
                  value={form.price}
                  onChange={(e) => setForm((f) => ({ ...f, price: e.target.value }))}
                  placeholder="35000"
                  className={INPUT}
                />
              </Field>
              {usesCondition ? (
                <Field label="Condition">
                  <select
                    value={form.condition}
                    onChange={(e) => setForm((f) => ({ ...f, condition: e.target.value }))}
                    className={INPUT}
                  >
                    {form.condition ? null : <option value="">Choose…</option>}
                    {CONDITIONS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
            </div>

            {template ? (
              <TemplateFields
                key={template.id}
                tenantId={tenantId}
                fields={template.fields}
                values={form.attributes}
                onChange={(key, value) => setForm((f) => ({ ...f, attributes: { ...f.attributes, [key]: value } }))}
              />
            ) : null}

            {form.options.length ? (
              <OptionsEditor
                label={form.optionLabel}
                options={form.options}
                onLabel={(optionLabel) => setForm((f) => ({ ...f, optionLabel }))}
                onChange={(options) => setForm((f) => ({ ...f, options }))}
              />
            ) : hasStock ? (
              <Field label="How many do you have?" hint="Goes down by one with each sale. The listing comes off sale at zero.">
                <input
                  inputMode="numeric"
                  value={form.quantity}
                  maxLength={4}
                  onChange={(e) => setForm((f) => ({ ...f, quantity: e.target.value }))}
                  className={INPUT}
                />
              </Field>
            ) : null}
            {!form.options.length && hasStock ? (
              <button
                type="button"
                // The stock there is goes to the first one.
                onClick={() => setForm((f) => ({ ...f, options: [{ ...newOption(), quantity: f.quantity }, newOption()] }))}
                className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-green"
              >
                <Icon name="plus" className="h-3.5 w-3.5" />
                It comes in sizes or colours
              </button>
            ) : null}

            {form.options.length || Number(form.quantity) > 1 ? (
              <Field label="Warn me when this many are left (optional)" hint="Leave it empty to use the number in Settings.">
                <input
                  inputMode="numeric"
                  value={form.lowStockAt}
                  maxLength={4}
                  onChange={(e) => setForm((f) => ({ ...f, lowStockAt: e.target.value }))}
                  className={INPUT}
                />
              </Field>
            ) : null}

            <Field label="Description (optional)">
              <textarea
                rows={3}
                value={form.description}
                maxLength={2000}
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                placeholder={usesCondition ? 'Size, colour, measurements, any flaws…' : 'Anything else a buyer should know'}
                className={INPUT}
              />
            </Field>

            <label className="mt-3 flex items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                checked={form.allowNegotiation}
                onChange={(e) => setForm((f) => ({ ...f, allowNegotiation: e.target.checked }))}
                className="h-4 w-4 accent-green"
              />
              Buyers can make an offer
            </label>

            {!listingId || draft ? (
              <label className={`mt-2 flex items-center gap-2 text-sm ${canPost ? 'text-ink' : 'text-muted'}`}>
                <input
                  type="checkbox"
                  checked={alsoPost && canPost}
                  disabled={!canPost}
                  onChange={(e) => setAlsoPost(e.target.checked)}
                  className="h-4 w-4 accent-green"
                />
                Also post to my WhatsApp Status
                {!canPost ? <span className="text-[11px]">(link WhatsApp in Channels first)</span> : null}
              </label>
            ) : null}

            {error ? <p className="mt-3 text-sm text-red">{error}</p> : null}

            <button
              type="submit"
              disabled={busy || uploading > 0}
              onClick={() => {
                publishing.current = true;
              }}
              className="mt-5 w-full rounded-pill bg-green py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            >
              {save.isPending ? 'Saving…' : draft ? 'Put it on sale' : listingId ? 'Save changes' : 'Add product'}
            </button>
            {draft ? (
              <button
                type="submit"
                disabled={busy || uploading > 0}
                onClick={() => {
                  publishing.current = false;
                }}
                className="mt-2 w-full rounded-pill border border-line py-2.5 text-sm font-semibold text-ink disabled:opacity-60"
              >
                Save and keep as a draft
              </button>
            ) : null}

            {listingId && live ? (
              <button
                type="button"
                disabled={busy || !canPost}
                title={canPost ? undefined : 'Link your WhatsApp in Channels first'}
                onClick={() => post.mutate()}
                className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-pill border border-green py-2 text-sm font-semibold text-green hover:bg-green-lt disabled:opacity-50"
              >
                <Icon name="whatsapp" className="h-4 w-4" />
                {post.isPending ? 'Posting…' : 'Post to my WhatsApp Status'}
              </button>
            ) : null}

            {listingId && live && tenant?.status === 'active' ? (
              <PaymentLink tenantId={tenantId} listingId={listingId} listedPrice={existing?.price} options={optionsToForm(existing?.variants)} optionLabel={existing?.variant_label} />
            ) : null}

            {listingId && existing?.status !== 'archived' ? (
              <div className="mt-3 flex gap-2">
                {live ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => sold.mutate()}
                    className="flex-1 rounded-pill border border-line py-2 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-60"
                  >
                    {existing.quantity_available > 1 ? 'Mark all as sold' : 'Mark as sold'}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm('Take this off sale? It stops showing on your store page. You can put it back any time.')) {
                      remove.mutate();
                    }
                  }}
                  className="flex-1 rounded-pill border border-line py-2 text-sm font-medium text-red hover:bg-surface-2 disabled:opacity-60"
                >
                  Take off sale
                </button>
              </div>
            ) : null}

            {listingId ? <StockHistory tenantId={tenantId} listingId={listingId} /> : null}
          </>
        )}
      </form>
    </div>
  );
}

// A link to send a buyer in chat, at a price agreed there, that only their
// number can pay: a discount agreed with one buyer can't be forwarded to
// another. The item comes off sale when it is paid; the link lasts three days.
function PaymentLink({ tenantId, listingId, listedPrice, options, optionLabel }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState(listedPrice != null ? String(Number(listedPrice)) : '');
  const [phone, setPhone] = useState('');
  const [variant, setVariant] = useState('');
  const [made, setMade] = useState(null);

  const create = useMutation({
    mutationFn: () => createPaymentLink(tenantId, listingId, { price, phone, variant: variant || null }),
    onSuccess: (result) => setMade(result),
    onError: (e) => toast(e.message, 'error'),
  });

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-3 w-full rounded-pill border border-line py-2 text-sm font-semibold text-ink hover:bg-surface-2"
      >
        💳 Payment link for a buyer
      </button>
    );
  }

  const share = made
    ? `https://wa.me/?text=${encodeURIComponent(`Here's the payment link (${formatNaira(made.price)}): ${made.url}`)}`
    : null;

  return (
    <div className="mt-3 rounded-lg border border-line p-3">
      <p className="text-xs font-medium text-muted">Payment link for a buyer</p>
      {made ? (
        <>
          <p className="mt-2 break-all rounded bg-surface-2 px-2 py-1.5 text-xs text-ink">{made.url}</p>
          <p className="mt-1 text-[11px] text-muted">
            {formatNaira(made.price)} · only the number ending {made.buyer_last4} can pay it · works for 3 days · the
            item comes off sale once it's paid
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() =>
                navigator.clipboard
                  ?.writeText(made.url)
                  .then(() => toast('Link copied', 'success'))
                  .catch(() => toast('Could not copy that link', 'error'))
              }
              className="flex-1 rounded-pill bg-green py-2 text-xs font-semibold text-white"
            >
              Copy link
            </button>
            <a
              href={share}
              target="_blank"
              rel="noreferrer"
              className="flex-1 rounded-pill border border-line py-2 text-center text-xs font-semibold text-ink"
            >
              Send on WhatsApp
            </a>
          </div>
        </>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          {options.length ? (
            <select
              value={variant}
              aria-label={optionLabel}
              onChange={(e) => {
                const option = options.find((o) => o.id === e.target.value);
                setVariant(e.target.value);
                setPrice(option?.price || (listedPrice != null ? String(Number(listedPrice)) : ''));
              }}
              className={INPUT}
            >
              <option value="">Choose the {(optionLabel ?? 'option').toLowerCase()}…</option>
              {options.map((o) => (
                <option key={o.id} value={o.id} disabled={!o.had}>
                  {o.name}
                  {o.had ? '' : ' (sold out)'}
                </option>
              ))}
            </select>
          ) : null}
          <input
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            aria-label="Agreed price"
            placeholder="Price"
            className={`${INPUT} min-w-0 flex-1`}
          />
          <input
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            aria-label="Buyer's WhatsApp number"
            placeholder="Buyer's number"
            className={`${INPUT} min-w-0 flex-1`}
          />
          <button
            type="button"
            disabled={create.isPending || !phone.trim() || (options.length > 0 && !variant)}
            onClick={() => create.mutate()}
            className="rounded-pill bg-green px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
          >
            {create.isPending ? 'Making…' : 'Make link'}
          </button>
        </div>
      )}
    </div>
  );
}

export const INPUT =
  'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-green/40';

export function Field({ label, hint, children }) {
  return (
    <label className="mt-3 block">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-[11px] text-muted">{hint}</span> : null}
    </label>
  );
}
