import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { fetchPublicProduct } from '../../lib/products.js';
import { fetchPublicOptions } from '../../lib/inventory.js';
import { formatNaira } from '../../lib/money.js';
import BrandMark from '../../components/ui/BrandMark.jsx';
import LogoLoader from '../../components/ui/LogoLoader.jsx';
import SiteFooter from '../../components/layout/SiteFooter.jsx';
import { firstImage, imageUrl, videoUrl } from '../../lib/images.js';
import { showAttribute } from '../../../shared/templates.js';
import { brandStyle } from '../../lib/tenants.js';
import { fetchStorefront, storePath, useViewCount } from '../../lib/storefront.js';
import { checkoutEnabled } from '../../lib/checkout.js';
import VariantPicker from '../../components/VariantPicker.jsx';
import CheckoutForm from '../../components/CheckoutForm.jsx';
import PaymentInProgress from '../../components/PaymentInProgress.jsx';
import Gallery from '../../components/Gallery.jsx';
import { Delivery } from '../../components/StoreInfo.jsx';

// One item.
//
// There is no cart and no marketplace — the product is discovered on WhatsApp
// Status, Instagram, Facebook, TikTok or its store's own page (Store.jsx), and
// this page is the far end of that link. It exists for three reasons a
// caption cannot cover:
//
//   - Instagram will not make a caption clickable, so a link in the bio or a
//     DM is the only route from "I want this" to a conversation.
//   - A forwarded link has to render as a photo and a price rather than bare
//     text, which means og: tags — injected by the Worker, not by React,
//     because a scraper does not run JavaScript.
//   - The bot needs to know which item a buyer means. The button below carries
//     the code into the opening message, so nobody has to describe the jacket.
//
// It reads through public_product(), which takes a code and returns one row.
// A plain anon SELECT policy would let anyone walk every tenant's catalogue.

const CONDITION = {
  brand_new: 'Brand new',
  excellent: 'Excellent condition',
  good: 'Good condition',
  fair: 'Fair condition',
};

export default function Product() {
  const { code } = useParams();
  const [product, setProduct] = useState(null);
  const [state, setState] = useState('loading');
  const [store, setStore] = useState(null);
  const [more, setMore] = useState([]);
  const [canPay, setCanPay] = useState(false);
  const [buying, setBuying] = useState(false);
  // Sizes or colours, when it comes in them, and the number of the one picked.
  const [options, setOptions] = useState([]);
  const [picked, setPicked] = useState(null);

  useEffect(() => {
    checkoutEnabled().then(setCanPay);
  }, []);

  // Where the store delivers, and a few more of its items, once the item
  // itself is on screen. Its own failure is silent: this is a nicety under the
  // thing the buyer came for.
  useEffect(() => {
    if (!product?.tenant_slug) return undefined;
    const ctl = new AbortController();
    fetchStorefront(product.tenant_slug, {}, { limit: 7, signal: ctl.signal })
      .then((found) => {
        if (!found?.items) return;
        setStore(found.store);
        setMore(found.items.items.filter((p) => p.public_code !== product.public_code).slice(0, 6));
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [product?.tenant_slug, product?.public_code]);

  const tapped = useViewCount(product?.tenant_slug, 'item', product?.public_code);

  // Bumped by "Check again" while somebody else is paying for the item.
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    // Arriving from "More from this store" lands at the top, not where the
    // last item's page was scrolled to.
    if (!reload) window.scrollTo(0, 0);
    (async () => {
      const [row, sizes] = await Promise.all([
        fetchPublicProduct(code).catch(() => null),
        // Without them the Worker still refuses a payment that names none.
        fetchPublicOptions(code).catch(() => []),
      ]);
      if (!active) return;
      setOptions(sizes);
      const left = sizes.filter((o) => o.available);
      setPicked((n) => (left.some((o) => o.number === n) ? n : left.length === 1 ? left[0].number : null));
      if (!row) {
        setState('missing');
        return;
      }
      setProduct(row);
      setState('ready');
    })();
    return () => {
      active = false;
    };
  }, [code, reload]);

  if (state === 'loading') return <LogoLoader fullScreen label="Loading" />;

  if (state === 'missing') {
    return (
      <Frame>
        <h1 className="font-display text-lg font-semibold">Item not available</h1>
        <p className="mt-2 text-sm text-muted">
          This listing has sold or been taken down.
        </p>
      </Frame>
    );
  }

  const option = options.find((o) => o.number === picked) ?? null;
  const price = option?.price ?? product.price;
  const name = option ? `${product.title}, ${option.name}` : product.title;
  // "From", while nothing is picked and they don't all cost the same.
  const from = !option && new Set(options.map((o) => Number(o.price))).size > 1;
  const choose = options.length > 0 && !option ? `Choose the ${(options[0].label ?? 'option').toLowerCase()} first` : null;

  const askLink = product.tenant_whatsapp
    ? `https://wa.me/${product.tenant_whatsapp}?text=${encodeURIComponent(
        canPay
          ? `Hi! I have a question about ${name} (${product.public_code}).`
          : `Hi! I want to buy ${name} (${product.public_code}) — ${formatNaira(price)}`
      )}`
    : null;

  // Checkout inside WhatsApp (Growth and Business, store's WhatsApp linked):
  // the store's chat with BUY and the code typed, which the bot there answers
  // with a cart (worker/lib/cart.js).
  const buyInChat =
    product.whatsapp_checkout && product.tenant_whatsapp
      ? `https://wa.me/${product.tenant_whatsapp}?text=${encodeURIComponent(`BUY ${product.public_code}${option ? `-${option.number}` : ''}`)}`
      : null;

  return (
    <Frame wide store={store}>
      <Gallery images={product.images ?? []} title={product.title} />

      {(product.videos ?? []).map((path) => (
        <video
          key={path}
          src={videoUrl(path)}
          poster={firstImage(product) ?? undefined}
          controls
          // Nothing is downloaded until they press play.
          preload="none"
          playsInline
          aria-label={`Video of ${product.title}`}
          className="mt-3 max-h-96 w-full rounded-card bg-ink"
        />
      ))}

      <div className="mt-4">
        <h1 className="font-display text-xl font-semibold text-ink">{product.title}</h1>
        <p className="mt-1 text-2xl font-semibold text-ink">
          {from ? <span className="text-base font-medium text-muted">From </span> : null}
          {formatNaira(from ? Math.min(...options.map((o) => Number(o.price))) : price)}
        </p>
        {product.condition ? (
          <p className="mt-1 text-sm text-muted">{CONDITION[product.condition] ?? product.condition}</p>
        ) : null}

        <Details fields={product.fields ?? []} attributes={product.attributes ?? {}} />

        {product.description ? (
          <p className="mt-4 whitespace-pre-line text-sm leading-relaxed text-text">
            {product.description}
          </p>
        ) : null}

        {options.length ? (
          <VariantPicker label={options[0].label} options={options} value={picked} onChange={setPicked} />
        ) : null}

        {/* Buy now when online payment is set up; WhatsApp otherwise, and
            always as the way to ask something first. While somebody else is
            paying for it, neither: one buyer at a time. */}
        {canPay && product.held_minutes && !buying ? (
          <PaymentInProgress
            minutes={product.held_minutes}
            onCheck={() => setReload((n) => n + 1)}
            onMine={() => setBuying(true)}
            askLink={askLink}
          />
        ) : canPay && buying ? (
          <CheckoutForm code={product.public_code} variant={picked} price={price} onCancel={() => setBuying(false)} />
        ) : canPay ? (
          <>
            <button
              type="button"
              disabled={Boolean(choose)}
              onClick={() => setBuying(true)}
              className="mt-6 block w-full rounded-pill bg-green py-3 text-center text-sm font-semibold text-white disabled:opacity-60"
            >
              {choose ?? 'Buy now'}
            </button>
            {buyInChat ? (
              <a
                href={buyInChat}
                onClick={tapped}
                className="mt-2 block rounded-pill border border-green/40 py-3 text-center text-sm font-semibold text-green"
              >
                Buy on WhatsApp
              </a>
            ) : null}
            {askLink ? (
              <a
                href={askLink}
                onClick={tapped}
                className="mt-2 block rounded-pill border border-line py-3 text-center text-sm font-semibold text-ink"
              >
                Ask on WhatsApp
              </a>
            ) : null}
          </>
        ) : askLink ? (
          <a
            href={askLink}
            onClick={tapped}
            className="mt-6 block rounded-pill bg-green py-3 text-center text-sm font-semibold text-white"
          >
            Buy on WhatsApp
          </a>
        ) : null}

        <p className="mt-3 text-center text-xs text-muted">
          Sold by{' '}
          {product.tenant_slug ? (
            <Link to={storePath(product.tenant_slug)} className="font-medium text-green">
              {product.tenant_name}
            </Link>
          ) : (
            product.tenant_name
          )}{' '}
          · Secure payment through Vendwyze
        </p>

        <Delivery store={store} className="mt-6" />
      </div>

      {more.length ? (
        <div className="mt-6 border-t border-line pt-5">
          <div className="flex items-baseline justify-between">
            <h2 className="font-display text-sm font-semibold text-ink">More from {product.tenant_name}</h2>
            <Link to={storePath(product.tenant_slug)} className="text-xs font-semibold text-green">
              See all
            </Link>
          </div>
          <ul className="mt-3 grid grid-cols-3 gap-2">
            {more.map((p) => (
              <li key={p.public_code}>
                <Link to={`/p/${p.public_code}`} className="block">
                  {imageUrl(p.image) ? (
                    <img
                      src={imageUrl(p.image)}
                      alt={p.title}
                      loading="lazy"
                      className="aspect-square w-full rounded-lg bg-surface-2 object-cover"
                    />
                  ) : (
                    <div className="aspect-square w-full rounded-lg bg-surface-2" />
                  )}
                  <p className="mt-1 truncate text-[11px] text-ink">{p.title}</p>
                  <p className="text-[11px] font-semibold text-ink">{formatNaira(p.price)}</p>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Frame>
  );
}

function Frame({ children, wide = false, store = null }) {
  return (
    <div className="min-h-dvh bg-bg px-4 py-6" style={brandStyle(store)}>
      <div className={`mx-auto ${wide ? 'max-w-md' : 'max-w-sm'}`}>
        <div className="mb-4 flex justify-center">
          <BrandMark className="h-8 w-8" />
        </div>
        <div className="card p-5">{children}</div>
      </div>
      <SiteFooter compact />
    </div>
  );
}

// The answers to what this kind of listing asks for (its template): a car's
// make, year and mileage. Extra photos and videos go last, full width.
function Details({ fields, attributes }) {
  const shown = fields.filter((f) => showAttribute(f, attributes[f.key]) != null);
  const photos = fields.filter((f) => ['image', 'video'].includes(f.type) && attributes[f.key]);
  if (!shown.length && !photos.length) return null;
  return (
    <>
      {shown.length ? (
        <dl className="mt-4 divide-y divide-line rounded-card border border-line text-sm">
          {shown.map((f) => (
            <div key={f.key} className={f.type === 'long_text' ? 'px-3 py-2' : 'flex justify-between gap-4 px-3 py-2'}>
              <dt className="shrink-0 text-muted">{f.label}</dt>
              <dd className={`break-words text-ink ${f.type === 'long_text' ? 'mt-0.5 whitespace-pre-line' : 'min-w-0 text-right'}`}>
                {showAttribute(f, attributes[f.key])}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {photos.map((f) => (
        <figure key={f.key} className="mt-4">
          <figcaption className="mb-1 text-xs text-muted">{f.label}</figcaption>
          {f.type === 'video' ? (
            <video src={videoUrl(attributes[f.key])} aria-label={f.label} controls preload="none" playsInline className="max-h-96 w-full rounded-card bg-ink" />
          ) : (
            <img src={imageUrl(attributes[f.key])} alt={f.label} loading="lazy" className="w-full rounded-card" />
          )}
        </figure>
      ))}
    </>
  );
}
