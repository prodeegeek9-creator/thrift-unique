-- Counting visits to store pages, and opening a store from the website.
-- Additive.

-- ── Views ────────────────────────────────────────────────────────────────────
--
-- One row per visitor, page and day, with how many times. Kept from now on
-- because a view nobody wrote down can't be counted later.
--
-- `visitor` is a keyed hash that changes every day (worker/routes/storefront.js):
-- enough to tell ten people from one person ten times, and no way back to who
-- it was or to what they looked at yesterday.
create table public.store_views (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  -- Lagos time.
  day date not null,
  kind text not null check (kind in ('store', 'item', 'whatsapp')),
  -- The item; null for the store's own page.
  product_id uuid references public.products(id) on delete cascade,
  visitor text not null check (char_length(visitor) between 8 and 64),
  -- Where they came from the first time that day.
  source text not null default 'direct' check (source in ('whatsapp', 'instagram', 'facebook', 'tiktok', 'google', 'other', 'direct')),
  hits integer not null default 1,
  unique nulls not distinct (tenant_id, day, kind, product_id, visitor)
);
create index store_views_product_idx on public.store_views (product_id) where product_id is not null;

create function public.record_store_view(store_slug text, p_kind text, p_code text, p_visitor text, p_source text)
returns void
language sql
set search_path = public, pg_temp
as $$
  insert into public.store_views as v (tenant_id, day, kind, product_id, visitor, source)
  select t.id, (now() at time zone 'Africa/Lagos')::date, p_kind, i.id, p_visitor, p_source
    from public.tenants t
    left join public.products i on i.tenant_id = t.id and i.public_code = upper(p_code)
   where t.slug = lower(store_slug) and t.status = 'active'
     -- An item that isn't this store's is nobody's view.
     and (p_code is null or i.id is not null) and (p_kind <> 'item' or i.id is not null)
  on conflict (tenant_id, day, kind, product_id, visitor)
    do update set hits = least(v.hits + 1, 1000);
$$;

-- The last p_days days, today included.
create function public.store_view_stats(target uuid, p_days integer default 7)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  with v as (
    select * from public.store_views
     where tenant_id = target and day > (now() at time zone 'Africa/Lagos')::date - p_days
  )
  select jsonb_build_object(
    'days', p_days,
    'visitors', (select count(distinct (day, visitor)) from v),
    'store_views', (select coalesce(sum(hits), 0) from v where kind = 'store'),
    'item_views', (select coalesce(sum(hits), 0) from v where kind = 'item'),
    'whatsapp_taps', (select coalesce(sum(hits), 0) from v where kind = 'whatsapp'),
    'top_items', coalesce((
      select jsonb_agg(jsonb_build_object('public_code', p.public_code, 'title', p.title, 'views', x.n) order by x.n desc, p.title)
        from (select product_id, sum(hits) as n from v where kind = 'item' group by 1 order by 2 desc limit 5) x
        join public.products p on p.id = x.product_id), '[]'::jsonb)
  );
$$;

alter table public.store_views enable row level security;
revoke all on public.store_views from anon, authenticated;
grant select, insert, update, delete on public.store_views to service_role;
revoke execute on function public.record_store_view(text, text, text, text, text), public.store_view_stats(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.record_store_view(text, text, text, text, text), public.store_view_stats(uuid, integer)
  to service_role;

-- ── Opening a store from the website ─────────────────────────────────────────
--
-- { business_name, store_type, category, tier, terms_version, accepted_at },
-- filled in on /onboarding. With it, sending the code from the store's phone
-- opens the store at once; without it the bot asks, as before.
alter table public.web_signup_codes add column details jsonb check (jsonb_typeof(details) = 'object');

notify pgrst, 'reload schema';
