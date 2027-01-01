-- The shared core: plans as data, listing templates, a job queue, and a record
-- of what changed in each store.
--
-- Apply BEFORE deploying the Worker that goes with it. Everything here is
-- additive or reads the same as before, so the Worker already running keeps
-- working in between. 0057 is the other half, for AFTER that deploy.
--
--   1. Plans        plans, features, limits and add-ons become rows the admin
--                   console edits. tenant_features stays what every check
--                   reads; it is now worked out from them.
--   2. Templates    what each kind of listing asks for (pets, cars, property).
--   3. Jobs         work that must happen after a save, recorded with the save.
--   4. Audit        who changed a listing, a team or a store, and how.
--   5. Listings     one function that saves a listing with its jobs.

-- ═════════════════════════════════════════════════════════════════════════════
-- 1. PLANS
-- ═════════════════════════════════════════════════════════════════════════════

create table public.features (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  name text not null,
  -- 'soon' is listed as coming, and never sold as working.
  status text not null default 'live' check (status in ('live', 'soon')),
  sort_order integer not null default 0
);

-- What can be counted. 'level' is how many exist now (live listings, staff);
-- 'monthly' is how many were used this calendar month, Lagos time.
create table public.meters (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  name text not null,
  kind text not null check (kind in ('level', 'monthly')),
  status text not null default 'live' check (status in ('live', 'soon')),
  sort_order integer not null default 0
);

create table public.plans (
  id text primary key check (id ~ '^[a-z][a-z0-9_-]{1,30}$'),
  name text not null check (char_length(name) between 2 and 40),
  -- One or two sentences: the sign-up bot and the homepage use it.
  summary text not null default '' check (char_length(summary) <= 300),
  -- What the plan cards list.
  highlights text[] not null default '{}',
  coming_soon text check (char_length(coming_soon) <= 200),
  -- Naira a month. Null until somebody decides it, and then it can't be sold.
  price numeric(12, 2) check (price > 0),
  commission_pct numeric(5, 2) not null check (commission_pct between 0 and 100),
  commission_negotiable boolean not null default false,
  -- Order from smallest to biggest: moving to a higher one is an upgrade.
  rank integer not null unique,
  on_sale boolean not null default false,
  updated_at timestamptz not null default now(),
  check (not on_sale or price is not null)
);
create trigger plans_touch before update on public.plans
  for each row execute function public.touch_updated_at();

create table public.plan_features (
  plan text not null references public.plans(id) on delete cascade,
  feature text not null references public.features(key) on delete cascade,
  primary key (plan, feature)
);

-- No row means no limit.
create table public.plan_limits (
  plan text not null references public.plans(id) on delete cascade,
  meter text not null references public.meters(key) on delete cascade,
  allowance integer not null check (allowance >= 0),
  primary key (plan, meter)
);

create table public.addons (
  id text primary key check (id ~ '^[a-z][a-z0-9_-]{1,30}$'),
  name text not null check (char_length(name) between 2 and 60),
  description text not null default '' check (char_length(description) <= 300),
  price numeric(12, 2) check (price >= 0),
  active boolean not null default true,
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);
create trigger addons_touch before update on public.addons
  for each row execute function public.touch_updated_at();

create table public.addon_features (
  addon text not null references public.addons(id) on delete cascade,
  feature text not null references public.features(key) on delete cascade,
  primary key (addon, feature)
);

-- Added to the plan's allowance, once per unit the store has.
create table public.addon_limits (
  addon text not null references public.addons(id) on delete cascade,
  meter text not null references public.meters(key) on delete cascade,
  extra integer not null check (extra > 0),
  primary key (addon, meter)
);

create table public.tenant_addons (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  addon text not null references public.addons(id),
  quantity integer not null default 1 check (quantity between 1 and 1000),
  -- What this store pays a month for each: kept when the add-on's own price
  -- changes later.
  price numeric(12, 2) not null check (price >= 0),
  created_at timestamptz not null default now(),
  primary key (tenant_id, addon)
);

-- A limit agreed with one store. Null allowance: no limit.
create table public.tenant_limits (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  meter text not null references public.meters(key) on delete cascade,
  allowance integer check (allowance >= 0),
  primary key (tenant_id, meter)
);

-- Extra units bought or given. They last until used.
create table public.usage_topups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  meter text not null references public.meters(key),
  quantity integer not null check (quantity > 0),
  remaining integer not null check (remaining between 0 and quantity),
  note text check (char_length(note) <= 200),
  created_at timestamptz not null default now()
);
create index usage_topups_left_idx on public.usage_topups (tenant_id, meter, created_at) where remaining > 0;

create table public.usage_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  meter text not null references public.meters(key),
  quantity integer not null check (quantity > 0),
  -- How much of it came out of topups rather than the month's allowance.
  from_topup integer not null default 0 check (from_topup >= 0),
  -- What it was for. The same ref twice counts once, so a retry is free.
  ref text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, meter, ref)
);
create index usage_events_month_idx on public.usage_events (tenant_id, meter, created_at);

-- ── What there is today ──────────────────────────────────────────────────────

insert into public.features (key, name, status, sort_order) values
  ('contacts',          'Buyer list',                'live', 10),
  ('disputes',          'Dispute handling',          'live', 20),
  ('escrow',            'Buyer protection',          'live', 30),
  ('whatsapp_checkout', 'Checkout inside WhatsApp',  'live', 40),
  ('photo_review',      'AI photo checks',           'live', 50),
  ('analytics',         'Sales analytics',           'live', 60),
  ('team',              'Staff accounts',            'live', 70),
  ('priority_support',  'Priority support',          'live', 80),
  ('publish_instagram', 'Instagram posting',         'soon', 90),
  ('publish_facebook',  'Facebook posting',          'soon', 100),
  ('publish_tiktok',    'TikTok posting',            'soon', 110),
  ('catalog_sync',      'WooCommerce sync',          'soon', 120),
  ('ai_match',          'Stock matching',            'soon', 130);

insert into public.meters (key, name, kind, status, sort_order) values
  ('active_listings',   'Live listings',       'level',   'live', 10),
  ('team_members',      'Team members',        'level',   'live', 20),
  ('ai_listings',       'AI listings',         'monthly', 'soon', 30),
  ('ai_images',         'AI images',           'monthly', 'soon', 40),
  ('assistant_replies', 'Assistant replies',   'monthly', 'soon', 50),
  ('websites',          'Connected websites',  'level',   'soon', 60),
  ('social_accounts',   'Social accounts',     'level',   'soon', 70);

-- The three plans on sale keep their names, prices and features. Connect and
-- Storefront wait, unpriced and off sale, for their prices.
insert into public.plans (id, name, summary, highlights, coming_soon, price, commission_pct, commission_negotiable, rank, on_sale) values
  ('connect', 'Connect', 'For businesses that already have a website.',
   array['WhatsApp listing bot', 'Checkout and payment links'], 'Website connection', null, 8, false, 10, false),
  ('starter', 'Starter', 'Listings shared to your WhatsApp Status and your own store page.',
   array['WhatsApp listing bot', 'WhatsApp Status posting', 'Your own store page', 'Checkout and payment links'],
   null, 10000, 8, false, 20, true),
  ('storefront', 'Storefront', 'For businesses without a website: your own store page, run from WhatsApp.',
   array['WhatsApp listing bot', 'WhatsApp Status posting', 'Your own store page', 'Checkout and payment links'],
   null, null, 8, false, 30, false),
  ('growth', 'Growth', 'Adds buyer protection, your buyer list and dispute handling.',
   array['Everything in Starter', 'Buyer protection (payment held until the buyer confirms)', 'Checkout inside WhatsApp: a cart and one payment link',
         'Your buyer list', 'Dispute handling', 'AI photo checks on items people bring you'],
   'Instagram and Facebook posting', 25000, 7, false, 40, true),
  ('business', 'Business', 'Adds sales analytics, staff logins and priority support.',
   array['Everything in Growth', 'Sales analytics', 'Staff accounts', 'Priority support'],
   'TikTok posting and WooCommerce sync', 75000, 7, true, 50, true);

insert into public.plan_features (plan, feature)
select p, f from unnest(array['growth', 'business']) p,
  unnest(array['contacts', 'disputes', 'escrow', 'whatsapp_checkout', 'photo_review', 'publish_instagram', 'publish_facebook']) f
union all
select 'business', f from unnest(array['analytics', 'team', 'priority_support', 'publish_tiktok', 'catalog_sync', 'ai_match']) f;

insert into public.addons (id, name, description, sort_order) values
  ('analytics', 'Advanced Analytics', 'Sales over time and which channel they came from.', 10),
  ('team', 'Additional Team Members', 'Staff logins. Each unit adds one person to the plan''s allowance.', 20);
insert into public.addon_features (addon, feature) values ('analytics', 'analytics'), ('team', 'team');
insert into public.addon_limits (addon, meter, extra) values ('team', 'team_members', 1);

-- ── A store's plan is a plan id ──────────────────────────────────────────────
--
-- The enum could only ever hold the three names it was made with. As text with
-- a foreign key, a plan added in the console can be given to a store. The
-- values are the same strings, so nothing that reads them changes.

drop function public.seed_tenant_features(uuid, tenant_tier);

alter table public.tenants alter column tier drop default;
alter table public.tenants
  alter column tier type text using tier::text,
  alter column next_tier type text using next_tier::text;
alter table public.tenants alter column tier set default 'starter';
alter table public.tenants
  add constraint tenants_tier_fkey foreign key (tier) references public.plans(id),
  add constraint tenants_next_tier_fkey foreign key (next_tier) references public.plans(id),
  -- The add-ons' monthly total, kept here by sync_tenant_entitlements() so the
  -- fee can be worked out from the store's row alone.
  add column addons_fee numeric(12, 2) not null default 0 check (addons_fee >= 0);
alter table public.plan_invoices
  alter column tier type text using tier::text,
  alter column from_tier type text using from_tier::text;
alter table public.signups alter column tier type text using tier::text;
alter table public.nudge_events alter column tier type text using tier::text;
drop type public.tenant_tier;

-- ── tenant_features: worked out, except where an admin decided ───────────────

alter table public.tenant_features
  add column source text not null default 'override' check (source in ('plan', 'addon', 'override'));

-- Rows that say what the plan says came from the plan. Any that differ, and
-- any switch that isn't a plan feature (pet_listings), were set by hand.
update public.tenant_features tf
   set source = 'plan'
  from public.tenants t
 where t.id = tf.tenant_id
   and exists (select 1 from public.features f where f.key = tf.flag)
   and tf.enabled = exists (select 1 from public.plan_features pf where pf.plan = t.tier and pf.feature = tf.flag);

create function public.sync_tenant_entitlements(target uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.tenant_features as tf (tenant_id, flag, enabled, source)
  select t.id, f.key,
         pf.feature is not null or extra.has,
         case when pf.feature is null and extra.has then 'addon' else 'plan' end
    from public.tenants t
   cross join public.features f
    left join public.plan_features pf on pf.plan = t.tier and pf.feature = f.key
   cross join lateral (
     select exists (
       select 1 from public.tenant_addons ta
         join public.addon_features af on af.addon = ta.addon
        where ta.tenant_id = t.id and af.feature = f.key
     ) as has
   ) extra
   where t.id = target
  on conflict (tenant_id, flag) do update
     set enabled = excluded.enabled, source = excluded.source
   where tf.source <> 'override';

  update public.tenants t
     set addons_fee = s.total
    from (select coalesce(sum(price * quantity), 0) as total from public.tenant_addons where tenant_id = target) s
   where t.id = target and t.addons_fee is distinct from s.total;
$$;

create function public.trg_tenant_plan_changed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.sync_tenant_entitlements(new.id);
  return null;
end;
$$;
create trigger tenants_plan_changed after insert or update of tier on public.tenants
  for each row execute function public.trg_tenant_plan_changed();

-- The name the Worker already calls when a store is made or approved. The plan
-- is on the store's row; the argument stays so either Worker can call it.
create function public.seed_tenant_features(target uuid, plan text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  select public.sync_tenant_entitlements(target);
$$;

select public.sync_tenant_entitlements(id) from public.tenants;

-- ── Limits ───────────────────────────────────────────────────────────────────

-- How many a store may have. Null is no limit.
create function public.tenant_allowance(target uuid, p_meter text)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
    when o.tenant_id is not null then o.allowance
    when pl.allowance is null then null
    else pl.allowance + coalesce((
      select sum(al.extra * ta.quantity)::integer
        from public.tenant_addons ta
        join public.addon_limits al on al.addon = ta.addon and al.meter = p_meter
       where ta.tenant_id = target
    ), 0)
  end
  from public.tenants t
  left join public.tenant_limits o on o.tenant_id = t.id and o.meter = p_meter
  left join public.plan_limits pl on pl.plan = t.tier and pl.meter = p_meter
  where t.id = target;
$$;

create function public.usage_month_start()
returns timestamptz
language sql
stable
set search_path = public, pg_temp
as $$
  select date_trunc('month', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos';
$$;

create function public.tenant_usage(target uuid, p_meter text)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case p_meter
    when 'active_listings' then
      (select count(*)::integer from public.products where tenant_id = target and status = 'active')
    when 'team_members' then
      (select count(*)::integer from public.tenant_members where tenant_id = target)
    else
      (select coalesce(sum(quantity), 0)::integer from public.usage_events
        where tenant_id = target and meter = p_meter and created_at >= public.usage_month_start())
  end;
$$;

-- Refuses one more when the store is at its limit. The lock is per store and
-- meter, so two saves at once can't both take the last place.
create function public.enforce_level_limit(target uuid, p_meter text, message text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_allowance integer := public.tenant_allowance(target, p_meter);
begin
  if v_allowance is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended(target::text || ':' || p_meter, 0));
  if public.tenant_usage(target, p_meter) >= v_allowance then
    -- PT409 makes the API answer 409; the hint is what the Worker looks for.
    raise exception using errcode = 'PT409', hint = 'limit_reached',
      message = replace(message, '{n}', v_allowance::text);
  end if;
end;
$$;

-- Live listings. An item going back on sale after a refund is not stopped: it
-- already had its place, and a refund must never fail over a plan limit.
create function public.trg_products_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'active' and (tg_op = 'INSERT' or old.status in ('draft', 'archived')) then
    perform public.enforce_level_limit(new.tenant_id, 'active_listings',
      'Your plan''s limit for live listings is {n}. Mark some as sold, remove some, or move to a bigger plan.');
  end if;
  return new;
end;
$$;
create trigger products_limit before insert or update of status on public.products
  for each row execute function public.trg_products_limit();

create function public.trg_members_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- The owner always fits, and a retry for somebody already there isn't one more.
  if new.role <> 'owner' and not exists (
    select 1 from public.tenant_members where tenant_id = new.tenant_id and user_id = new.user_id
  ) then
    perform public.enforce_level_limit(new.tenant_id, 'team_members',
      'Your plan''s limit for team members is {n}. Remove someone, or move to a bigger plan.');
  end if;
  return new;
end;
$$;
create trigger tenant_members_limit before insert on public.tenant_members
  for each row execute function public.trg_members_limit();

-- Counts a use against the month, then against topups. All or nothing.
create function public.consume_usage(target uuid, p_meter text, p_quantity integer, p_ref text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_allowance integer;
  v_used integer;
  v_need integer;
  v_left integer;
  v_take integer;
  r record;
begin
  if p_quantity is null or p_quantity < 1 then
    raise exception 'consume_usage needs a quantity of 1 or more';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(target::text || ':' || p_meter, 0));
  if exists (select 1 from public.usage_events where tenant_id = target and meter = p_meter and ref = p_ref) then
    return jsonb_build_object('ok', true, 'repeat', true);
  end if;

  v_allowance := public.tenant_allowance(target, p_meter);
  select coalesce(sum(quantity - from_topup), 0) into v_used from public.usage_events
   where tenant_id = target and meter = p_meter and created_at >= public.usage_month_start();
  v_need := case when v_allowance is null then 0
                 else greatest(p_quantity - greatest(v_allowance - v_used, 0), 0) end;

  if v_need > 0 then
    select coalesce(sum(remaining), 0) into v_left from public.usage_topups
     where tenant_id = target and meter = p_meter;
    if v_left < v_need then
      return jsonb_build_object('ok', false, 'allowance', v_allowance, 'used', v_used, 'topup', v_left);
    end if;
    v_left := v_need;
    for r in select id, remaining from public.usage_topups
              where tenant_id = target and meter = p_meter and remaining > 0
              order by created_at, id for update loop
      exit when v_left = 0;
      v_take := least(r.remaining, v_left);
      update public.usage_topups set remaining = remaining - v_take where id = r.id;
      v_left := v_left - v_take;
    end loop;
  end if;

  insert into public.usage_events (tenant_id, meter, quantity, from_topup, ref)
  values (target, p_meter, p_quantity, v_need, p_ref);
  return jsonb_build_object('ok', true);
end;
$$;

-- What a store can use and what is left: the one answer every screen reads.
create function public.tenant_entitlements(target uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'plan', jsonb_build_object('id', p.id, 'name', p.name),
    'features', coalesce((
      select jsonb_object_agg(flag, enabled) from public.tenant_features where tenant_id = t.id), '{}'::jsonb),
    'addons', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'quantity', ta.quantity, 'price', ta.price)
                       order by a.sort_order, a.id)
        from public.tenant_addons ta join public.addons a on a.id = ta.addon
       where ta.tenant_id = t.id), '[]'::jsonb),
    'limits', (
      select jsonb_agg(jsonb_build_object(
               'meter', m.key, 'name', m.name, 'kind', m.kind, 'status', m.status,
               'allowance', public.tenant_allowance(t.id, m.key),
               'used', public.tenant_usage(t.id, m.key),
               'override', exists (select 1 from public.tenant_limits o where o.tenant_id = t.id and o.meter = m.key),
               'topup', (select coalesce(sum(remaining), 0) from public.usage_topups u
                          where u.tenant_id = t.id and u.meter = m.key)
             ) order by m.sort_order)
        from public.meters m)
  )
  from public.tenants t join public.plans p on p.id = t.tier
  where t.id = target;
$$;

-- ── Editing them ─────────────────────────────────────────────────────────────

-- The whole catalogue, for the Worker to keep for a few seconds at a time.
create function public.plan_catalog()
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'plans', (select jsonb_agg(
        (to_jsonb(p) - 'updated_at') || jsonb_build_object(
          'features', coalesce((select jsonb_agg(feature order by feature) from public.plan_features where plan = p.id), '[]'::jsonb),
          'limits', coalesce((select jsonb_object_agg(meter, allowance) from public.plan_limits where plan = p.id), '{}'::jsonb)
        ) order by p.rank) from public.plans p),
    'features', (select jsonb_agg(to_jsonb(f) order by f.sort_order) from public.features f),
    'meters', (select jsonb_agg(to_jsonb(m) order by m.sort_order) from public.meters m),
    'addons', coalesce((select jsonb_agg(
        (to_jsonb(a) - 'updated_at') || jsonb_build_object(
          'features', coalesce((select jsonb_agg(feature order by feature) from public.addon_features where addon = a.id), '[]'::jsonb),
          'limits', coalesce((select jsonb_object_agg(meter, extra) from public.addon_limits where addon = a.id), '{}'::jsonb)
        ) order by a.sort_order, a.id) from public.addons a), '[]'::jsonb)
  );
$$;

-- A plan and everything on it, in one go. Stores on it follow at once.
create function public.save_plan(p_plan jsonb)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id text := p_plan->>'id';
  v_tenant uuid;
begin
  insert into public.plans as p
    (id, name, summary, highlights, coming_soon, price, commission_pct, commission_negotiable, rank, on_sale)
  values (
    v_id, p_plan->>'name', coalesce(p_plan->>'summary', ''),
    array(select jsonb_array_elements_text(coalesce(p_plan->'highlights', '[]'::jsonb))),
    nullif(p_plan->>'coming_soon', ''), (p_plan->>'price')::numeric, (p_plan->>'commission_pct')::numeric,
    coalesce((p_plan->>'commission_negotiable')::boolean, false),
    coalesce((p_plan->>'rank')::integer, (select coalesce(max(rank), 0) + 10 from public.plans)),
    coalesce((p_plan->>'on_sale')::boolean, false)
  )
  on conflict (id) do update set
    name = excluded.name, summary = excluded.summary, highlights = excluded.highlights,
    coming_soon = excluded.coming_soon, price = excluded.price, commission_pct = excluded.commission_pct,
    commission_negotiable = excluded.commission_negotiable, on_sale = excluded.on_sale,
    rank = coalesce((p_plan->>'rank')::integer, p.rank);

  delete from public.plan_features where plan = v_id;
  insert into public.plan_features (plan, feature)
  select v_id, jsonb_array_elements_text(coalesce(p_plan->'features', '[]'::jsonb));

  delete from public.plan_limits where plan = v_id;
  insert into public.plan_limits (plan, meter, allowance)
  select v_id, key, value::integer from jsonb_each_text(coalesce(p_plan->'limits', '{}'::jsonb)) where value is not null;

  for v_tenant in select id from public.tenants where tier = v_id loop
    perform public.sync_tenant_entitlements(v_tenant);
  end loop;
end;
$$;

create function public.save_addon(p_addon jsonb)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id text := p_addon->>'id';
  v_tenant uuid;
begin
  insert into public.addons (id, name, description, price, active, sort_order)
  values (
    v_id, p_addon->>'name', coalesce(p_addon->>'description', ''), (p_addon->>'price')::numeric,
    coalesce((p_addon->>'active')::boolean, true), (select coalesce(max(sort_order), 0) + 10 from public.addons)
  )
  on conflict (id) do update set
    name = excluded.name, description = excluded.description, price = excluded.price, active = excluded.active;

  delete from public.addon_features where addon = v_id;
  insert into public.addon_features (addon, feature)
  select v_id, jsonb_array_elements_text(coalesce(p_addon->'features', '[]'::jsonb));

  delete from public.addon_limits where addon = v_id;
  insert into public.addon_limits (addon, meter, extra)
  select v_id, key, value::integer from jsonb_each_text(coalesce(p_addon->'limits', '{}'::jsonb)) where value::integer > 0;

  for v_tenant in select tenant_id from public.tenant_addons where addon = v_id loop
    perform public.sync_tenant_entitlements(v_tenant);
  end loop;
end;
$$;

-- Quantity 0 takes the add-on away.
create function public.set_tenant_addon(target uuid, p_addon text, p_quantity integer, p_price numeric)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if p_quantity <= 0 then
    delete from public.tenant_addons where tenant_id = target and addon = p_addon;
  else
    insert into public.tenant_addons (tenant_id, addon, quantity, price)
    values (target, p_addon, p_quantity, p_price)
    on conflict (tenant_id, addon) do update set quantity = excluded.quantity, price = excluded.price;
  end if;
  perform public.sync_tenant_entitlements(target);
end;
$$;

-- On or off for this store whatever its plan; null goes back to the plan.
create function public.set_tenant_feature(target uuid, p_flag text, p_enabled boolean)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if p_enabled is null then
    delete from public.tenant_features where tenant_id = target and flag = p_flag;
    perform public.sync_tenant_entitlements(target);
  else
    insert into public.tenant_features (tenant_id, flag, enabled, source)
    values (target, p_flag, p_enabled, 'override')
    on conflict (tenant_id, flag) do update set enabled = excluded.enabled, source = 'override';
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 2. LISTING TEMPLATES
-- ═════════════════════════════════════════════════════════════════════════════
--
-- A template is what one kind of listing asks for. Its fields live in a
-- version, and a version never changes: a listing remembers the one it was
-- saved with, so editing a template can't break a listing already up.
--
-- fields: [{ key, label, type, required, options?, unit?, help?, private? }]
-- checked by shared/templates.js, which the Worker and the dashboard share.

create table public.listing_templates (
  id uuid primary key default gen_random_uuid(),
  -- Null: everybody's. Otherwise one store's own.
  tenant_id uuid references public.tenants(id) on delete cascade,
  name text not null check (char_length(name) between 2 and 60),
  -- Whether listings also carry the standard condition (Brand new … Fair).
  uses_condition boolean not null default false,
  title_example text check (char_length(title_example) <= 80),
  active boolean not null default true,
  sort_order integer not null default 0,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index listing_templates_name_idx on public.listing_templates
  (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
create trigger listing_templates_touch before update on public.listing_templates
  for each row execute function public.touch_updated_at();

create table public.listing_template_versions (
  template_id uuid not null references public.listing_templates(id) on delete cascade,
  version integer not null,
  fields jsonb not null check (jsonb_typeof(fields) = 'array'),
  created_at timestamptz not null default now(),
  primary key (template_id, version)
);

alter table public.products
  add column template_id uuid,
  add column template_version integer,
  add column attributes jsonb not null default '{}'::jsonb check (jsonb_typeof(attributes) = 'object'),
  add constraint products_template_fkey foreign key (template_id, template_version)
    references public.listing_template_versions(template_id, version),
  -- A house has no "Good / Fair". The default stays for callers that omit it.
  alter column condition drop not null;
create index products_template_idx on public.products (template_id) where template_id is not null;

create function public.save_listing_template(p_template jsonb)
returns uuid
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid := (p_template->>'id')::uuid;
  v_version integer;
  v_fields jsonb := coalesce(p_template->'fields', '[]'::jsonb);
begin
  if v_id is null then
    insert into public.listing_templates (tenant_id, name, uses_condition, title_example, active, sort_order)
    values (
      (p_template->>'tenant_id')::uuid, p_template->>'name',
      coalesce((p_template->>'uses_condition')::boolean, false), nullif(p_template->>'title_example', ''),
      coalesce((p_template->>'active')::boolean, true),
      (select coalesce(max(sort_order), 0) + 10 from public.listing_templates)
    ) returning id into v_id;
    insert into public.listing_template_versions (template_id, version, fields) values (v_id, 1, v_fields);
    return v_id;
  end if;

  select version into v_version from public.listing_templates where id = v_id for update;
  if not found then
    raise exception using errcode = 'PT404', message = 'No such template';
  end if;
  -- Only a change to the fields is a new version.
  if (select fields from public.listing_template_versions where template_id = v_id and version = v_version) <> v_fields then
    v_version := v_version + 1;
    insert into public.listing_template_versions (template_id, version, fields) values (v_id, v_version, v_fields);
  end if;
  update public.listing_templates set
    name = p_template->>'name',
    uses_condition = coalesce((p_template->>'uses_condition')::boolean, false),
    title_example = nullif(p_template->>'title_example', ''),
    active = coalesce((p_template->>'active')::boolean, true),
    version = v_version
  where id = v_id;
  return v_id;
end;
$$;

select public.save_listing_template(t) from jsonb_array_elements($json$[
  {"name": "General item", "uses_condition": true, "title_example": "Brown leather jacket", "fields": []},
  {"name": "Pets", "title_example": "Male Lhasa Apso puppy", "fields": [
    {"key": "breed", "label": "Breed", "type": "text", "required": true},
    {"key": "age", "label": "Age", "type": "text", "required": true, "help": "e.g. 8 weeks"},
    {"key": "gender", "label": "Gender", "type": "select", "required": true, "options": ["Male", "Female", "Mixed litter"]},
    {"key": "vaccination", "label": "Vaccination status", "type": "select", "required": true, "options": ["Fully vaccinated", "Partly vaccinated", "Not vaccinated"]},
    {"key": "health", "label": "Health information", "type": "long_text", "required": false},
    {"key": "location", "label": "Location", "type": "text", "required": true}
  ]},
  {"name": "Cars", "title_example": "Toyota Corolla 2015", "fields": [
    {"key": "make", "label": "Make", "type": "text", "required": true},
    {"key": "model", "label": "Model", "type": "text", "required": true},
    {"key": "year", "label": "Year", "type": "number", "required": true, "min": 1950, "max": 2100, "plain": true},
    {"key": "mileage", "label": "Mileage", "type": "number", "required": false, "unit": "km", "min": 0},
    {"key": "transmission", "label": "Transmission", "type": "select", "required": true, "options": ["Automatic", "Manual"]},
    {"key": "fuel", "label": "Fuel type", "type": "select", "required": true, "options": ["Petrol", "Diesel", "Hybrid", "Electric", "CNG"]},
    {"key": "car_condition", "label": "Condition", "type": "select", "required": true, "options": ["Brand new", "Foreign used", "Nigerian used"]}
  ]},
  {"name": "Real estate", "title_example": "3-bedroom flat in Lekki", "fields": [
    {"key": "property_type", "label": "Property type", "type": "select", "required": true, "options": ["Flat or apartment", "House", "Land", "Shop", "Office", "Warehouse"]},
    {"key": "location", "label": "Location", "type": "text", "required": true},
    {"key": "bedrooms", "label": "Bedrooms", "type": "number", "required": false, "min": 0},
    {"key": "bathrooms", "label": "Bathrooms", "type": "number", "required": false, "min": 0},
    {"key": "size", "label": "Property size", "type": "number", "required": false, "unit": "sqm", "min": 0},
    {"key": "availability", "label": "Availability", "type": "select", "required": true, "options": ["For sale", "For rent", "Short let"]}
  ]},
  {"name": "Electronics", "uses_condition": true, "title_example": "iPhone 13, 128GB", "fields": [
    {"key": "brand", "label": "Brand", "type": "text", "required": true},
    {"key": "model", "label": "Model", "type": "text", "required": true},
    {"key": "specifications", "label": "Specifications", "type": "long_text", "required": false},
    {"key": "warranty", "label": "Warranty", "type": "text", "required": false, "help": "e.g. 6 months"}
  ]}
]$json$::jsonb) t;

-- A shared link shows the listing's details too, minus any field marked as
-- for the team only.
drop function public.public_product(text);
create function public.public_product(code text)
returns table (
  public_code text,
  title text,
  description text,
  condition product_condition,
  price numeric,
  images text[],
  tenant_name text,
  tenant_slug text,
  tenant_whatsapp text,
  whatsapp_checkout boolean,
  held_minutes integer,
  fields jsonb,
  attributes jsonb
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    p.public_code, p.title, p.description, p.condition, p.price, p.images,
    t.name, t.slug, t.whatsapp_number,
    coalesce(t.waha_status = 'WORKING' and exists (
      select 1 from public.tenant_features tf
      where tf.tenant_id = t.id and tf.flag = 'whatsapp_checkout' and tf.enabled
    ), false),
    case
      when p.held_until > now()
        then greatest(1, ceil(extract(epoch from (p.held_until - now())) / 60))::integer
    end,
    f.shown,
    coalesce((select jsonb_object_agg(x->>'key', p.attributes->(x->>'key'))
                from jsonb_array_elements(f.shown) x where p.attributes ? (x->>'key')), '{}'::jsonb)
  from public.products p
  join public.tenants t on t.id = p.tenant_id
  left join public.listing_template_versions v on v.template_id = p.template_id and v.version = p.template_version
  cross join lateral (
    select coalesce(jsonb_agg(x order by n), '[]'::jsonb) as shown
      from jsonb_array_elements(coalesce(v.fields, '[]'::jsonb)) with ordinality e(x, n)
     where not coalesce((x->>'private')::boolean, false)
  ) f
  where p.public_code = upper(code)
    and p.status = 'active'
    and t.status = 'active'
    and t.billing_status <> 'paused';
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 3. JOBS
-- ═════════════════════════════════════════════════════════════════════════════
--
-- Recorded in the same transaction as whatever needs them, so neither exists
-- without the other. worker/lib/jobs.js runs them: straight after the request,
-- and from the minute cron for anything that was missed or has to be retried.

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade,
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  -- At most one unfinished job per key.
  dedupe_key text,
  attempts integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 20),
  run_at timestamptz not null default now(),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index jobs_due_idx on public.jobs (run_at) where status in ('queued', 'running');
create index jobs_failed_idx on public.jobs (created_at desc) where status = 'failed';
create unique index jobs_dedupe_idx on public.jobs (dedupe_key) where status in ('queued', 'running');

create function public.enqueue_job(p_kind text, p_tenant uuid default null, p_payload jsonb default '{}'::jsonb,
  p_dedupe text default null, p_run_at timestamptz default now(), p_max_attempts integer default 5)
returns uuid
language sql
set search_path = public, pg_temp
as $$
  insert into public.jobs (kind, tenant_id, payload, dedupe_key, run_at, max_attempts)
  values (p_kind, p_tenant, coalesce(p_payload, '{}'::jsonb), p_dedupe, coalesce(p_run_at, now()), coalesce(p_max_attempts, 5))
  on conflict (dedupe_key) where status in ('queued', 'running') do nothing
  returning id;
$$;

-- Hands out due jobs, each to one runner. A job whose runner died is handed
-- out again when its lease runs out.
create function public.claim_jobs(p_limit integer default 10, p_lease_seconds integer default 120)
returns setof public.jobs
language plpgsql
set search_path = public, pg_temp
as $$
begin
  update public.jobs set status = 'failed', locked_until = null, finished_at = now(),
         last_error = coalesce(last_error, 'It stopped part-way and ran out of tries')
   where status = 'running' and locked_until < now() and attempts >= max_attempts;

  return query
  update public.jobs j
     set status = 'running', attempts = j.attempts + 1, locked_until = now() + make_interval(secs => p_lease_seconds)
   where j.id in (
     select d.id from public.jobs d
      where (d.status = 'queued' and d.run_at <= now()) or (d.status = 'running' and d.locked_until < now())
      order by d.run_at
      limit p_limit
      for update skip locked)
  returning j.*;
end;
$$;

-- p_attempt is the attempt being reported, so a runner that overran its lease
-- can't overwrite the one that took over. Waits 1, 4, 9… minutes to retry.
create function public.finish_job(p_id uuid, p_attempt integer, p_error text default null, p_retry boolean default true)
returns text
language sql
set search_path = public, pg_temp
as $$
  update public.jobs set
    status = case when p_error is null then 'done'
                  when p_retry and attempts < max_attempts then 'queued' else 'failed' end,
    run_at = case when p_error is not null and p_retry and attempts < max_attempts
                  then now() + make_interval(mins => attempts * attempts) else run_at end,
    finished_at = case when p_error is not null and p_retry and attempts < max_attempts then null else now() end,
    last_error = left(p_error, 500),
    locked_until = null
  where id = p_id and status = 'running' and attempts = p_attempt
  returning status;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 4. WHAT CHANGED IN A STORE
-- ═════════════════════════════════════════════════════════════════════════════
--
-- Written by triggers, so every way in is covered: the dashboard, the bot, a
-- sale, a refund. save_listing() says who and from where; without that, a
-- signed-in person is the actor, and otherwise it was Vendwyze itself.

create table public.tenant_audit (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  actor uuid,
  source text not null check (source in ('dashboard', 'whatsapp', 'admin', 'system')),
  action text not null,
  subject_id uuid,
  subject text,
  -- { column: [before, after] }
  changes jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index tenant_audit_recent_idx on public.tenant_audit (tenant_id, id desc);

-- A store being deleted takes its log with it; nothing else removes a line.
create function public.tenant_audit_is_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  raise exception 'tenant_audit is append-only (attempted %)', tg_op;
end;
$$;
create trigger tenant_audit_no_change before update or delete on public.tenant_audit
  for each row execute function public.tenant_audit_is_append_only();

-- The columns of `watched` that differ.
create function public.jsonb_changes(before jsonb, after jsonb, watched text[])
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_object_agg(k, jsonb_build_array(before->k, after->k)), '{}'::jsonb)
    from unnest(watched) k where (before->k) is distinct from (after->k);
$$;

create function public.write_tenant_audit(p_tenant uuid, p_action text, p_subject_id uuid, p_subject text, p_changes jsonb, p_actor uuid default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := coalesce(nullif(current_setting('app.actor', true), '')::uuid, auth.uid(), p_actor);
begin
  insert into public.tenant_audit (tenant_id, actor, source, action, subject_id, subject, changes)
  values (
    p_tenant, v_actor,
    coalesce(nullif(current_setting('app.source', true), ''), case when v_actor is null then 'system' else 'dashboard' end),
    p_action, p_subject_id, left(p_subject, 200), p_changes
  );
exception when others then
  -- A sale or a refund must not fail because its log line did.
  raise warning 'tenant_audit: % not recorded: %', p_action, sqlerrm;
end;
$$;

create function public.trg_audit_products()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_changes jsonb;
begin
  if tg_op = 'INSERT' then
    perform public.write_tenant_audit(new.tenant_id, 'listing.created', new.id, new.title,
      jsonb_build_object('price', jsonb_build_array(null, new.price), 'status', jsonb_build_array(null, new.status)));
  elsif tg_op = 'DELETE' then
    perform public.write_tenant_audit(old.tenant_id, 'listing.deleted', old.id, old.title, '{}'::jsonb);
  else
    v_changes := public.jsonb_changes(to_jsonb(old), to_jsonb(new), array['title', 'description', 'price', 'condition',
      'status', 'quantity_available', 'images', 'allow_negotiation', 'min_discount_pct', 'attributes', 'template_id']);
    if v_changes = '{}'::jsonb then return null; end if;
    perform public.write_tenant_audit(new.tenant_id,
      case when new.status is distinct from old.status then
        case new.status when 'sold' then 'listing.sold' when 'archived' then 'listing.archived'
                        when 'active' then 'listing.live' else 'listing.updated' end
      else 'listing.updated' end,
      new.id, new.title, v_changes);
  end if;
  return null;
end;
$$;
create trigger products_audit after insert or update or delete on public.products
  for each row execute function public.trg_audit_products();

create function public.trg_audit_members()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    perform public.write_tenant_audit(new.tenant_id, 'team.added', new.user_id, coalesce(new.display_name, new.email),
      jsonb_build_object('role', jsonb_build_array(null, new.role)), new.invited_by);
  elsif tg_op = 'DELETE' then
    perform public.write_tenant_audit(old.tenant_id, 'team.removed', old.user_id, coalesce(old.display_name, old.email),
      jsonb_build_object('role', jsonb_build_array(old.role, null)));
  elsif new.role is distinct from old.role then
    perform public.write_tenant_audit(new.tenant_id, 'team.role', new.user_id, coalesce(new.display_name, new.email),
      jsonb_build_object('role', jsonb_build_array(old.role, new.role)));
  end if;
  return null;
end;
$$;
create trigger tenant_members_audit after insert or update or delete on public.tenant_members
  for each row execute function public.trg_audit_members();

create function public.trg_audit_tenants()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_changes jsonb := public.jsonb_changes(to_jsonb(old), to_jsonb(new),
    array['name', 'logo_url', 'brand_color', 'whatsapp_number', 'tier', 'commission_pct', 'status']);
begin
  if v_changes <> '{}'::jsonb then
    perform public.write_tenant_audit(new.id, case when v_changes ? 'tier' then 'store.plan' else 'store.updated' end,
      new.id, new.name, v_changes);
  end if;
  return null;
end;
$$;
create trigger tenants_audit after update on public.tenants
  for each row execute function public.trg_audit_tenants();

-- ═════════════════════════════════════════════════════════════════════════════
-- 5. SAVING A LISTING
-- ═════════════════════════════════════════════════════════════════════════════
--
-- The listing, its audit line and its jobs, together or not at all. Only the
-- Worker calls it, after checking the person, the template and the fields.
-- p_expect_quantity: the stock the person was looking at. If one sold in the
-- meantime, their edit would put it back, so it is refused instead.

create function public.save_listing(
  p_tenant uuid,
  p_fields jsonb,
  p_id uuid default null,
  p_actor uuid default null,
  p_source text default 'dashboard',
  p_expect_quantity integer default null,
  p_jobs jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.products;
  v_new public.products;
  v_job jsonb;
begin
  perform set_config('app.actor', coalesce(p_actor::text, ''), true);
  perform set_config('app.source', coalesce(p_source, ''), true);

  if p_id is null then
    v_new := jsonb_populate_record(null::public.products,
      '{"condition": "good", "images": [], "quantity_available": 1, "status": "active", "allow_negotiation": false, "attributes": {}}'::jsonb || p_fields);
    insert into public.products (tenant_id, title, description, category, condition, price, images, quantity_available,
      status, allow_negotiation, min_discount_pct, template_id, template_version, attributes)
    values (p_tenant, v_new.title, v_new.description, v_new.category, v_new.condition, v_new.price, v_new.images,
      v_new.quantity_available, v_new.status, v_new.allow_negotiation, v_new.min_discount_pct, v_new.template_id,
      v_new.template_version, v_new.attributes)
    returning * into v_row;
  else
    select * into v_row from public.products where id = p_id and tenant_id = p_tenant for update;
    if not found then
      raise exception using errcode = 'PT404', message = 'No such listing';
    end if;
    if p_expect_quantity is not null and v_row.quantity_available <> p_expect_quantity then
      raise exception using errcode = 'PT409', hint = 'stock_changed',
        message = 'The stock changed while you were editing. Close this and open it again.';
    end if;
    v_new := jsonb_populate_record(v_row, p_fields);
    update public.products set
      title = v_new.title, description = v_new.description, category = v_new.category, condition = v_new.condition,
      price = v_new.price, images = v_new.images, quantity_available = v_new.quantity_available, status = v_new.status,
      allow_negotiation = v_new.allow_negotiation, min_discount_pct = v_new.min_discount_pct, sold_at = v_new.sold_at,
      template_id = v_new.template_id, template_version = v_new.template_version, attributes = v_new.attributes
    where id = p_id
    returning * into v_row;
  end if;

  for v_job in select * from jsonb_array_elements(coalesce(p_jobs, '[]'::jsonb)) loop
    perform public.enqueue_job(v_job->>'kind', p_tenant,
      coalesce(v_job->'payload', '{}'::jsonb) || jsonb_build_object('product_id', v_row.id),
      (v_job->>'kind') || ':' || v_row.id, now(), coalesce((v_job->>'max_attempts')::integer, 5));
  end loop;

  return to_jsonb(v_row);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- WHO MAY READ AND CALL WHAT
-- ═════════════════════════════════════════════════════════════════════════════

do $$
declare
  t text;
begin
  foreach t in array array['features', 'meters', 'plans', 'plan_features', 'plan_limits', 'addons', 'addon_features',
    'addon_limits', 'tenant_addons', 'tenant_limits', 'usage_topups', 'usage_events', 'listing_templates',
    'listing_template_versions', 'jobs', 'tenant_audit'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end;
$$;

-- The dashboard reads three of them itself. Everything else goes through the
-- Worker, and nothing here is written from a browser.
create policy "templates are readable" on public.listing_templates
  for select to authenticated using (tenant_id is null or tenant_id in (select public.current_tenant_ids()));
create policy "template versions are readable" on public.listing_template_versions
  for select to authenticated using (exists (
    select 1 from public.listing_templates t
     where t.id = template_id and (t.tenant_id is null or t.tenant_id in (select public.current_tenant_ids()))));
create policy "managers read their store's log" on public.tenant_audit
  for select to authenticated using (public.has_tenant_role(tenant_id, array['owner', 'manager']::staff_role[]));
grant select on public.listing_templates, public.listing_template_versions, public.tenant_audit to authenticated;

do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('sync_tenant_entitlements', 'trg_tenant_plan_changed',
      'seed_tenant_features', 'tenant_allowance', 'usage_month_start', 'tenant_usage', 'enforce_level_limit',
      'trg_products_limit', 'trg_members_limit', 'consume_usage', 'tenant_entitlements', 'plan_catalog', 'save_plan',
      'save_addon', 'set_tenant_addon', 'set_tenant_feature', 'save_listing_template', 'public_product', 'enqueue_job',
      'claim_jobs', 'finish_job', 'tenant_audit_is_append_only', 'jsonb_changes', 'write_tenant_audit',
      'trg_audit_products', 'trg_audit_members', 'trg_audit_tenants', 'save_listing') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
grant execute on function public.public_product(text) to anon, authenticated;

notify pgrst, 'reload schema';
