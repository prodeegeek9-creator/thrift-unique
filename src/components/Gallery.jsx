import { useEffect, useRef, useState } from 'react';
import { imageUrl } from '../lib/images.js';

// An item's photos: swiped on a phone, tapped along the strip below anywhere.
// Only the first loads with the page; the rest wait until they are near.
export default function Gallery({ images = [], title }) {
  const photos = images.map(imageUrl).filter(Boolean);
  const strip = useRef(null);
  const [at, setAt] = useState(0);

  // Another item in the same page starts at its own first photo.
  useEffect(() => {
    strip.current?.scrollTo({ left: 0 });
    setAt(0);
  }, [images]);

  if (!photos.length) return null;
  const show = (i) => strip.current?.scrollTo({ left: i * strip.current.clientWidth, behavior: 'smooth' });

  return (
    <div>
      <div className="relative">
        <ul
          ref={strip}
          aria-label={`Photos of ${title}`}
          tabIndex={photos.length > 1 ? 0 : undefined}
          onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / Math.max(1, e.currentTarget.clientWidth)))}
          className="flex snap-x snap-mandatory overflow-x-auto rounded-card bg-surface-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {photos.map((src, i) => (
            <li key={src} className="w-full shrink-0 snap-center">
              <img
                src={src}
                alt={photos.length > 1 ? `${title}, photo ${i + 1} of ${photos.length}` : title}
                loading={i ? 'lazy' : 'eager'}
                decoding="async"
                className="aspect-square w-full object-cover"
              />
            </li>
          ))}
        </ul>
        {photos.length > 1 ? (
          <span className="absolute bottom-2 right-2 rounded-pill bg-ink/70 px-2 py-0.5 text-[11px] font-medium text-white">
            {Math.min(at, photos.length - 1) + 1}/{photos.length}
          </span>
        ) : null}
      </div>
      {photos.length > 1 ? (
        <div className="mt-2 flex gap-2">
          {photos.map((src, i) => (
            <button
              key={src}
              type="button"
              onClick={() => show(i)}
              aria-label={`Photo ${i + 1}`}
              aria-current={i === at || undefined}
              className={`h-14 w-14 overflow-hidden rounded-lg border-2 ${i === at ? 'border-green' : 'border-transparent'}`}
            >
              <img src={src} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
