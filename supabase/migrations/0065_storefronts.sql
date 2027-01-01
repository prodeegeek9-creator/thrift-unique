-- Hosted storefronts: what a store says about itself, where it delivers, and a
-- catalogue that can be searched and filtered.
--
-- Additive: the Worker already running doesn't read any of it, so this can be
-- applied before the deploy that goes with it. public_store() and
-- public_product() are unchanged.
--
--   1. storefronts        one row per store, made the first time it is saved
--   2. delivery_options   where a store sends things, and what it charges
--   3. public_storefront  a store's page without its items
--   4. public_catalogue   its live items: search, filters, sorting, pages

create table public.storefronts (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  about text check (char_length(about) <= 600),
  -- A path in product-images, like the logo and the listings' photos.
  cover_url text check (char_length(cover_url) <= 300),
  address text check (char_length(address) <= 200),
  city text check (char_length(city) <= 80),
  state text check (char_length(state) <= 40),
  hours text check (char_length(hours) <= 120),
  -- Shown to buyers, so apart from the number the store runs on.
  phone text check (char_length(phone) <= 20),
  email text check (char_length(email) <= 120),
  instagram text check (instagram ~ '^[A-Za-z0-9._]{1,30}$'),
  delivery_note text check (char_length(delivery_note) <= 400),
  -- What a search engine shows. Without them, the store's name and "about".
  seo_title text check (char_length(seo_title) <= 70),
  seo_description text check (char_length(seo_description) <= 170),
  updated_at timestamptz not null default now()
);
create trigger storefronts_touch before update on public.storefronts
  for each row execute function public.touch_updated_at();

create table public.delivery_options (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  kind text not null default 'delivery' check (kind in ('delivery', 'pickup')),
  area text not null check (char_length(area) between 2 and 80),
  -- Naira. 0 is free; null is "ask the store".
  fee numeric(12, 2) check (fee >= 0),
  eta text check (char_length(eta) <= 60),
  sort_order integer not null default 0
);
create index delivery_options_tenant_idx on public.delivery_options (tenant_id, sort_order);

-- The page's details, its logo and its delivery list, together. Only the
-- Worker calls it, after checking who is asking and every path in it
-- (worker/routes/storefronts.js). A key left out of p_store is emptied.
create function public.save_storefront(p_tenant uuid, p_actor uuid, p_store jsonb, p_delivery jsonb)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_before jsonb;
  v_after jsonb;
  v_changes jsonb;
  v_delivery jsonb;
begin
  perform set_config('app.actor', coalesce(p_actor::text, ''), true);
  perform set_config('app.source', 'dashboard', true);

  -- One save at a time for a store, or two would each add their own list.
  perform 1 from public.tenants where id = p_tenant for update;
  if not found then
    raise exception using errcode = 'PT404', message = 'No such store';
  end if;

  select to_jsonb(s) into v_before from public.storefronts s where s.tenant_id = p_tenant;
  select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'area', area, 'fee', fee, 'eta', eta) order by sort_order), '[]'::jsonb)
    into v_delivery from public.delivery_options where tenant_id = p_tenant;

  insert into public.storefronts as s
    (tenant_id, about, cover_url, address, city, state, hours, phone, email, instagram, delivery_note, seo_title, seo_description)
  values (p_tenant, p_store->>'about', p_store->>'cover_url', p_store->>'address', p_store->>'city', p_store->>'state',
    p_store->>'hours', p_store->>'phone', p_store->>'email', p_store->>'instagram', p_store->>'delivery_note',
    p_store->>'seo_title', p_store->>'seo_description')
  on conflict (tenant_id) do update set
    about = excluded.about, cover_url = excluded.cover_url, address = excluded.address, city = excluded.city,
    state = excluded.state, hours = excluded.hours, phone = excluded.phone, email = excluded.email,
    instagram = excluded.instagram, delivery_note = excluded.delivery_note, seo_title = excluded.seo_title,
    seo_description = excluded.seo_description
  returning to_jsonb(s) into v_after;

  update public.tenants set logo_url = p_store->>'logo_url'
   where id = p_tenant and logo_url is distinct from p_store->>'logo_url';

  delete from public.delivery_options where tenant_id = p_tenant;
  insert into public.delivery_options (tenant_id, kind, area, fee, eta, sort_order)
  select p_tenant, coalesce(o->>'kind', 'delivery'), o->>'area', (o->>'fee')::numeric, o->>'eta', n
    from jsonb_array_elements(coalesce(p_delivery, '[]'::jsonb)) with ordinality e(o, n);

  v_changes := public.jsonb_changes(coalesce(v_before, '{}'::jsonb), v_after, array['about', 'cover_url', 'address', 'city',
    'state', 'hours', 'phone', 'email', 'instagram', 'delivery_note', 'seo_title', 'seo_description']);
  if v_delivery is distinct from (
    select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'area', area, 'fee', fee, 'eta', eta) order by sort_order), '[]'::jsonb)
      from public.delivery_options where tenant_id = p_tenant
  ) then
    v_changes := v_changes || jsonb_build_object('delivery', jsonb_build_array(null, null));
  end if;
  if v_changes <> '{}'::jsonb then
    perform public.write_tenant_audit(p_tenant, 'storefront.updated', p_tenant,
      (select name from public.tenants where id = p_tenant), v_changes);
  end if;
end;
$$;

-- A live store's page, or null. A paused store gives its name and nothing else,
-- as public_store() does.
create function public.public_storefront(store_slug text)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select case when t.billing_status = 'paused' then
    jsonb_build_object('name', t.name, 'slug', t.slug, 'paused', true)
  else jsonb_build_object(
    'name', t.name,
    'slug', t.slug,
    'logo_url', t.logo_url,
    'brand_color', t.brand_color,
    'whatsapp_number', t.whatsapp_number,
    'takes_items', (
      t.store_type is distinct from 'brand'
      and t.waha_session is not null
      and t.waha_status = 'WORKING'
    ),
    'about', s.about, 'cover_url', s.cover_url, 'address', s.address, 'city', s.city, 'state', s.state,
    'hours', s.hours, 'phone', s.phone, 'email', s.email, 'instagram', s.instagram,
    'delivery_note', s.delivery_note, 'seo_title', s.seo_title, 'seo_description', s.seo_description,
    'delivery', coalesce((
      select jsonb_agg(jsonb_build_object('kind', d.kind, 'area', d.area, 'fee', d.fee, 'eta', d.eta) order by d.sort_order)
        from public.delivery_options d where d.tenant_id = t.id), '[]'::jsonb)
  ) end
  from public.tenants t
  left join public.storefronts s on s.tenant_id = t.id
  where t.slug = lower(store_slug)
    and t.status = 'active';
$$;

-- One page of a store's live items, and what they can be filtered by.
--
--   p: { q, category, condition, min, max, attrs: { key: value }, sort, offset, limit }
--
-- An item's category is the one the store gave it, or else the kind of listing
-- it is when that kind asks for details of its own (Cars, Pets). The choices in
-- a category come from the templates' own fields, so a car store filters by
-- transmission and a pet store by gender, with nothing written here for either.
--
-- A field marked as for the team only is never searched, offered or filtered
-- by: narrowing a list by a hidden answer would give the answer away.
create function public.public_catalogue(store_slug text, p jsonb default '{}'::jsonb)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  with live as materialized (
    select i.id, i.public_code, i.title, i.price, i.condition, i.images[1] as image, i.quantity_available, i.created_at,
           i.attributes, f.shown,
           coalesce(nullif(btrim(i.category), ''), case when jsonb_array_length(coalesce(v.fields, '[]'::jsonb)) > 0 then lt.name end) as category,
           lower(concat_ws(' ', i.title, i.description, i.category, i.public_code, lt.name, (
             select string_agg(i.attributes->>(x->>'key'), ' ') from jsonb_array_elements(f.shown) x
              where x->>'type' in ('text', 'long_text', 'number', 'select', 'multiselect')
           ))) as hay
      from public.tenants t
      join public.products i on i.tenant_id = t.id and i.status = 'active'
      left join public.listing_templates lt on lt.id = i.template_id
      left join public.listing_template_versions v on v.template_id = i.template_id and v.version = i.template_version
     cross join lateral (
       select coalesce(jsonb_agg(x order by n), '[]'::jsonb) as shown
         from jsonb_array_elements(coalesce(v.fields, '[]'::jsonb)) with ordinality e(x, n)
        where not coalesce((x->>'private')::boolean, false)
     ) f
     where t.slug = lower(store_slug) and t.status = 'active' and t.billing_status <> 'paused'
  ),
  -- What the filters are offered for: the category being looked at.
  scope as (
    select * from live
     where nullif(p->>'category', '') is null or lower(category) = lower(p->>'category')
  ),
  found as (
    select * from scope s
     where (nullif(p->>'condition', '') is null or s.condition::text = p->>'condition')
       and ((p->>'min') is null or s.price >= (p->>'min')::numeric)
       and ((p->>'max') is null or s.price <= (p->>'max')::numeric)
       and not exists (
         select 1 from regexp_split_to_table(lower(btrim(coalesce(p->>'q', ''))), '\s+') w
          where w <> '' and position(w in s.hay) = 0)
       and not exists (
         select 1 from jsonb_each_text(coalesce(p->'attrs', '{}'::jsonb)) a
          where not exists (
            select 1 from jsonb_array_elements(s.shown) x
             where x->>'key' = a.key and x->>'type' in ('select', 'multiselect', 'boolean')
               and (s.attributes->>a.key = a.value or s.attributes->a.key ? a.value)))
  ),
  choices as (
    select x->>'key' as key, min(x->>'label') as label, min(x->>'type') as type, c.value, count(*) as n, min(e.at) as at
      from scope s
     cross join lateral jsonb_array_elements(s.shown) with ordinality e(x, at)
     cross join lateral (
       select jsonb_array_elements_text(case when jsonb_typeof(s.attributes->(x->>'key')) = 'array'
                then s.attributes->(x->>'key') else jsonb_build_array(s.attributes->(x->>'key')) end) as value
     ) c
     where x->>'type' in ('select', 'multiselect', 'boolean') and c.value is not null
     group by 1, 4
  )
  select jsonb_build_object(
    'total', (select count(*) from found),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'public_code', i.public_code, 'title', i.title, 'price', i.price, 'condition', i.condition,
               'image', i.image, 'category', i.category, 'available', i.quantity_available) order by i.pos)
        from (
          select *, row_number() over (order by
                   case when p->>'sort' = 'price_asc' then price end asc,
                   case when p->>'sort' = 'price_desc' then price end desc,
                   created_at desc, id) as pos
            from found
           order by pos
          offset greatest(coalesce((p->>'offset')::integer, 0), 0)
           limit least(greatest(coalesce((p->>'limit')::integer, 24), 1), 48)
        ) i), '[]'::jsonb),
    -- The whole store's, so a buyer can move between them.
    'all', (select count(*) from live),
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name)
        from (select min(category) as name, count(*) as n from live where category is not null group by lower(category)) c), '[]'::jsonb),
    'conditions', coalesce((
      select jsonb_agg(c order by c) from (select distinct condition as c from scope where condition is not null) c), '[]'::jsonb),
    'price', (select jsonb_build_object('min', min(price), 'max', max(price)) from scope),
    -- Only what there is a choice of.
    'fields', coalesce((
      select jsonb_agg(jsonb_build_object('key', key, 'label', label, 'type', type, 'options', options) order by at, key)
        from (select key, min(label) as label, min(type) as type, min(at) as at, jsonb_agg(value order by n desc, value) as options
                from choices group by key having count(*) > 1) c), '[]'::jsonb)
  );
$$;

-- All of it is the Worker's: the browser asks the Worker.
do $$
declare
  t text;
  f regprocedure;
begin
  foreach t in array array['storefronts', 'delivery_options'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('save_storefront', 'public_storefront', 'public_catalogue') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
