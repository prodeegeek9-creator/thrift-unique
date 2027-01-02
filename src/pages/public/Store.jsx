import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigationType, useParams, useSearchParams } from 'react-router-dom';
import { brandStyle } from '../../lib/tenants.js';
import { fetchStorefront, hostedStore, takeInline, useViewCount } from '../../lib/storefront.js';
import { formatNaira } from '../../lib/money.js';
import { imageUrl } from '../../lib/images.js';
import { CONDITIONS, SORTS, filterQuery, readFilters } from '../../../shared/catalogue.js';
import BrandMark from '../../components/ui/BrandMark.jsx';
import Icon from '../../components/ui/Icon.jsx';
import LogoLoader from '../../components/ui/LogoLoader.jsx';
import SiteFooter from '../../components/layout/SiteFooter.jsx';
import { Contact, Delivery } from '../../components/StoreInfo.jsx';

// A store's own page: /s/<slug>, or "/" on the store's own domain.
//
// Every store on the platform gets one, kept apart from every other store —
// its name, its colour, its listings and its WhatsApp, with nothing from
// anybody else's catalogue beside them. It is an add-on to how a store already
// sells (WhatsApp, Instagram, a link in a DM), not a marketplace: one link a
// store can put in its bio instead of posting items one at a time. Each item
// opens its own /p/<code> page, which is where buying starts. A thrift store
// with its WhatsApp linked also offers "Sell with us", the start of the item
// intake in worker/lib/intake.js.
//
// What is being searched for lives in the address (shared/catalogue.js), so
// "jeans under ₦10,000" can be sent to somebody. The Worker does the looking
// (public_catalogue(), migration 0065), a page of items at a time.

// The list as it was left, for coming back from an item: same items, same
// place, nothing to load.
let left = null;

export default function Store() {
  const params = useParams();
  const slug = (params.slug ?? hostedStore ?? '').toLowerCase();
  const [search, setSearch] = useSearchParams();
  const filters = useMemo(() => readFilters(search), [search]);
  const query = filterQuery(filters);
  const back = useNavigationType() === 'POP';

  const [view, setView] = useState(() => {
    if (back && left?.slug === slug && left.query === query) return left;
    return takeInline(slug, query) ?? null;
  });
  const [state, setState] = useState(view ? 'ready' : 'loading');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const shown = useRef(view);
  shown.current = view;

  useEffect(() => {
    if (shown.current?.slug === slug && shown.current.query === query) return undefined;
    const ctl = new AbortController();
    setBusy(true);
    setFailed(false);
    fetchStorefront(slug, filters, { signal: ctl.signal })
      .then((found) => {
        setView(found ? { slug, query, ...found } : null);
        setState(found ? 'ready' : 'missing');
        setBusy(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setBusy(false);
        setFailed(true);
        setState((s) => (s === 'loading' ? 'failed' : s));
      });
    return () => ctl.abort();
  }, [slug, query, filters, retry]);

  useLayoutEffect(() => {
    if (back && left && shown.current === left) window.scrollTo(0, left.scroll ?? 0);
    return () => {
      left = shown.current ? { ...shown.current, scroll: window.scrollY } : null;
    };
    // Once: on arriving, and on leaving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const store = view?.store;
  const tapped = useViewCount(store && !store.paused ? store.slug : null, 'store');

  useEffect(() => {
    if (store?.name) document.title = store.seo_title || store.name;
  }, [store?.name, store?.seo_title]);

  if (state === 'loading') return <LogoLoader fullScreen label="Loading" />;
  if (state === 'failed') {
    return (
      <Notice title="The store didn't load" body="Check your connection and try again.">
        <button
          type="button"
          onClick={() => {
            setState('loading');
            setRetry((n) => n + 1);
          }}
          className="mt-4 rounded-pill bg-green px-5 py-2 text-sm font-semibold text-white"
        >
          Try again
        </button>
      </Notice>
    );
  }
  if (state === 'missing') return <Notice title="Store not found" body="This store doesn't exist, or isn't open yet." />;
  if (store.paused) {
    return <Notice title={store.name} body="This store is temporarily unavailable. Please check back soon." />;
  }

  const { items } = view;
  const change = (patch, { replace = false } = {}) => {
    const next = { ...filters, ...patch };
    setSearch(filterQuery(next), { replace, preventScrollReset: true });
  };

  async function more() {
    setBusy(true);
    setFailed(false);
    const at = view;
    try {
      const next = await fetchStorefront(slug, filters, { offset: items.items.length });
      if (shown.current !== at || !next) return;
      // One listed since the first page would push another onto both.
      const have = new Set(items.items.map((i) => i.public_code));
      const fresh = next.items.items.filter((i) => !have.has(i.public_code));
      setView({ ...at, items: { ...items, total: next.items.items.length ? next.items.total : have.size, items: [...items.items, ...fresh] } });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const wa = (text) => (store.whatsapp_number ? `https://wa.me/${store.whatsapp_number}?text=${encodeURIComponent(text)}` : null);
  const sell = store.takes_items ? wa(`SELL — I'd like ${store.name} to sell an item for me`) : null;
  const filtered = Boolean(query && query !== `sort=${filters.sort}`);

  return (
    <div className="min-h-dvh bg-bg" style={brandStyle(store)}>
      <Header store={store} count={items.all} chat={wa(`Hi ${store.name}! I found your store online.`)} onChat={tapped} />

      <main className="mx-auto max-w-3xl px-4 pb-5">
        {items.all ? (
          <Finder key={slug} filters={filters} items={items} onChange={change} />
        ) : null}

        {items.items.length ? (
          <>
            {filtered ? (
              <p className="mb-3 text-xs text-muted" role="status">
                {items.total} item{items.total === 1 ? '' : 's'} found.{' '}
                <button type="button" onClick={() => setSearch('')} className="font-semibold text-green">
                  Show everything
                </button>
              </p>
            ) : null}
            <ul className={`grid grid-cols-2 gap-3 sm:grid-cols-3 ${busy ? 'opacity-60' : ''}`} aria-busy={busy}>
              {items.items.map((p, i) => (
                <Item key={p.public_code} item={p} eager={i < 4} />
              ))}
            </ul>
            {items.items.length < items.total ? (
              <button
                type="button"
                onClick={more}
                disabled={busy}
                className="mx-auto mt-5 block rounded-pill border border-line bg-surface px-6 py-2.5 text-sm font-semibold text-ink disabled:opacity-60"
              >
                {busy ? 'Loading…' : `Show more (${items.total - items.items.length} left)`}
              </button>
            ) : null}
          </>
        ) : (
          <div className="py-16 text-center text-sm text-muted">
            {filtered ? (
              <>
                <p>Nothing matches that.</p>
                <button type="button" onClick={() => setSearch('')} className="mt-2 font-semibold text-green">
                  Show everything
                </button>
              </>
            ) : (
              <p>Nothing listed right now. Check back soon, or message the store on WhatsApp.</p>
            )}
          </div>
        )}
        {failed ? (
          <p role="alert" className="mt-3 text-center text-sm text-red">
            That didn't load. Check your connection and{' '}
            <button type="button" onClick={() => setRetry((n) => n + 1)} className="font-semibold underline">
              try again
            </button>
            .
          </p>
        ) : null}

        <div className="mt-8 grid gap-6 sm:grid-cols-2">
          <Delivery store={store} />
          <Contact store={store} />
        </div>

        {sell ? (
          <section className="card mt-8 p-5 text-center">
            <h2 className="font-display text-base font-semibold text-ink">Got something to sell?</h2>
            <p className="mt-1 text-sm text-muted">
              Send it to {store.name} on WhatsApp. We'll take the details and let you know once it's listed.
            </p>
            <a
              href={sell}
              className="mt-3 inline-block rounded-pill border border-green px-5 py-2 text-sm font-semibold text-green"
            >
              Sell with us
            </a>
          </section>
        ) : null}
      </main>

      <SiteFooter compact />
    </div>
  );
}

function Notice({ title, body, children }) {
  return (
    <div className="min-h-dvh bg-bg px-4 py-10">
      <div className="card mx-auto max-w-sm p-5 text-center">
        <BrandMark className="mx-auto h-8 w-8" />
        <h1 className="mt-3 font-display text-lg font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-muted">{body}</p>
        {children}
      </div>
    </div>
  );
}

function Header({ store, count, chat, onChat }) {
  const logo = imageUrl(store.logo_url);
  const cover = imageUrl(store.cover_url);
  const place = [store.city, store.state].filter(Boolean).join(', ');
  return (
    <header className="border-b border-line bg-surface">
      {cover ? <img src={cover} alt="" className="mx-auto h-36 w-full max-w-5xl object-cover sm:h-52" /> : null}
      <div className="mx-auto max-w-3xl px-4 py-4">
        <div className="flex items-center gap-3">
          {logo ? (
            <img src={logo} alt="" className={`h-14 w-14 shrink-0 rounded-full border-2 border-surface bg-surface object-cover ${cover ? '-mt-10 h-16 w-16' : ''}`} />
          ) : (
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-green text-lg font-semibold text-white">
              {store.name.slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h1 className="break-words font-display text-lg font-semibold leading-tight text-ink">{store.name}</h1>
            <p className="text-xs text-muted">
              {[`${count} item${count === 1 ? '' : 's'} for sale`, place].filter(Boolean).join(' · ')}
            </p>
          </div>
          {chat ? (
            <a
              href={chat}
              onClick={onChat}
              className="flex shrink-0 items-center gap-1.5 rounded-pill bg-green px-4 py-2 text-xs font-semibold text-white"
            >
              <Icon name="whatsapp" className="h-4 w-4" />
              WhatsApp
            </a>
          ) : null}
        </div>
        {store.about ? <p className="mt-3 whitespace-pre-line text-sm leading-relaxed text-text">{store.about}</p> : null}
      </div>
    </header>
  );
}

function Item({ item, eager }) {
  const src = imageUrl(item.image);
  return (
    <li>
      <Link to={`/p/${item.public_code}`} className="card block h-full overflow-hidden">
        {src ? (
          <img
            src={src}
            alt=""
            loading={eager ? 'eager' : 'lazy'}
            decoding="async"
            className="aspect-square w-full bg-surface-2 object-cover"
          />
        ) : (
          <div className="aspect-square w-full bg-line" />
        )}
        <div className="p-2.5">
          <p className="line-clamp-2 text-sm font-medium leading-snug text-ink">{item.title}</p>
          <p className="mt-0.5 text-sm font-semibold text-ink">{formatNaira(item.price)}</p>
          <p className="text-xs text-muted">
            {[CONDITIONS[item.condition], item.available > 1 ? `${item.available} left` : null].filter(Boolean).join(' · ')}
          </p>
        </div>
      </Link>
    </li>
  );
}

// ── Search and filters ───────────────────────────────────────────────────────

const yesNo = (type, v) => (type === 'boolean' ? { true: 'Yes', false: 'No' }[v] ?? v : v);

function Finder({ filters, items, onChange }) {
  const [text, setText] = useState(filters.q ?? '');
  const [open, setOpen] = useState(false);
  const typed = useRef(text);

  // "Show everything", or Back, empties the box too.
  useEffect(() => {
    if ((filters.q ?? '') !== typed.current.trim().replace(/\s+/g, ' ')) {
      typed.current = filters.q ?? '';
      setText(typed.current);
    }
  }, [filters.q]);

  // Looks once they pause, not at every letter. Typing replaces the address,
  // so Back leaves the page rather than walking through the letters.
  const go = useRef(onChange);
  go.current = onChange;
  useEffect(() => {
    if (text.trim().replace(/\s+/g, ' ') === (filters.q ?? '')) return undefined;
    const t = setTimeout(() => go.current({ q: text.trim().replace(/\s+/g, ' ') || undefined }, { replace: true }), 400);
    return () => clearTimeout(t);
  }, [text, filters.q]);

  const on = ['condition', 'min', 'max'].filter((k) => filters[k] !== undefined).length + Object.keys(filters.attrs ?? {}).length;
  // A store with a handful of items needs no filters in the way.
  const worth = items.all > 5 || on > 0 || Boolean(filters.q || filters.category);
  if (!worth) return <div className="h-5" />;

  // Fields belong to a category: its filters go with it.
  const category = (name) => onChange({ category: name, attrs: undefined });
  const chosen = filters.category?.toLowerCase();

  return (
    <div className="sticky top-0 z-10 -mx-4 mb-3 border-b border-line bg-bg px-4 pb-3 pt-3">
      <div className="flex gap-2">
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            e.currentTarget.querySelector('input').blur();
          }}
          className="relative min-w-0 flex-1"
        >
          <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          {/* 16px: a smaller box makes an iPhone zoom in. */}
          <input
            type="search"
            value={text}
            maxLength={80}
            onChange={(e) => {
              typed.current = e.target.value;
              setText(e.target.value);
            }}
            placeholder="Search this store"
            aria-label="Search this store"
            enterKeyHint="search"
            className="w-full rounded-pill border border-line bg-surface py-2 pl-9 pr-3 text-base outline-none focus:border-green/40 sm:text-sm"
          />
        </form>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`shrink-0 rounded-pill border px-4 text-sm font-semibold ${on ? 'border-green bg-green-lt text-green' : 'border-line bg-surface text-ink'}`}
        >
          Filter{on ? ` (${on})` : ''}
        </button>
      </div>

      {items.categories.length > 1 || filters.category ? (
        <div className="-mx-4 mt-2.5 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <Chip on={!chosen} onClick={() => category(undefined)}>
            All
          </Chip>
          {items.categories.map((c) => (
            <Chip key={c.name} on={c.name.toLowerCase() === chosen} onClick={() => category(c.name)}>
              {c.name} <span className="opacity-60">{c.count}</span>
            </Chip>
          ))}
        </div>
      ) : null}

      {open ? <Panel filters={filters} items={items} on={on} onChange={onChange} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function Chip({ on, onClick, children }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`shrink-0 whitespace-nowrap rounded-pill border px-3 py-1.5 text-xs font-semibold ${on ? 'border-green bg-green text-white' : 'border-line bg-surface text-ink'}`}
    >
      {children}
    </button>
  );
}

const SELECT = 'mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-base outline-none focus:border-green/40 sm:text-sm';

function Panel({ filters, items, on, onChange, onClose }) {
  const pick = (key) => (e) => onChange({ [key]: e.target.value || undefined });
  const attr = (key) => (e) => onChange({ attrs: { ...filters.attrs, [key]: e.target.value || undefined } });
  return (
    <div className="mt-3 max-h-[60dvh] overflow-y-auto rounded-card border border-line bg-surface p-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="text-xs font-medium text-muted">
          Sort by
          <select value={filters.sort ?? 'new'} onChange={pick('sort')} className={SELECT}>
            {Object.entries(SORTS).map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
        </label>
        {items.conditions.length > 1 || filters.condition ? (
          <label className="text-xs font-medium text-muted">
            Condition
            <select value={filters.condition ?? ''} onChange={pick('condition')} className={SELECT}>
              <option value="">Any</option>
              {Object.entries(CONDITIONS).filter(([id]) => items.conditions.includes(id) || id === filters.condition).map(([id, label]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </label>
        ) : null}
        <Price key={`min${filters.min ?? ''}`} label="From (₦)" value={filters.min} hint={items.price.min} onSet={(min) => onChange({ min })} />
        <Price key={`max${filters.max ?? ''}`} label="Up to (₦)" value={filters.max} hint={items.price.max} onSet={(max) => onChange({ max })} />
        {items.fields.map((f) => (
          <label key={f.key} className="text-xs font-medium text-muted">
            {f.label}
            <select value={filters.attrs?.[f.key] ?? ''} onChange={attr(f.key)} className={SELECT}>
              <option value="">Any</option>
              {f.options.map((o) => (
                <option key={o} value={o}>{yesNo(f.type, o)}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between">
        <button
          type="button"
          disabled={!on}
          onClick={() => onChange({ condition: undefined, min: undefined, max: undefined, attrs: undefined })}
          className="text-xs font-semibold text-muted disabled:opacity-50"
        >
          Clear filters
        </button>
        <button type="button" onClick={onClose} className="rounded-pill bg-green px-4 py-2 text-xs font-semibold text-white">
          Show {items.total} item{items.total === 1 ? '' : 's'}
        </button>
      </div>
    </div>
  );
}

// Applied when they leave the box, so "5000" isn't searched as 5, 50, 500.
function Price({ label, value, hint, onSet }) {
  const [text, setText] = useState(value ?? '');
  const apply = () => {
    const n = Number(String(text).replace(/[^\d.]/g, ''));
    const next = String(text).trim() && Number.isFinite(n) ? n : undefined;
    if (next !== value) onSet(next);
  };
  return (
    <label className="text-xs font-medium text-muted">
      {label}
      <input
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={apply}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        placeholder={hint != null ? Number(hint).toLocaleString('en-NG') : ''}
        className={SELECT}
      />
    </label>
  );
}
