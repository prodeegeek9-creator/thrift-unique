-- A store's own website: listings go out to it, and its sales come back.
--
-- Apply BEFORE deploying the Worker that goes with it, and after 0059 (its
-- adjust_stock() is what a website's sale is recorded with). Additive: the
-- Worker already running keeps working.
--
--   1. Connections    a store's websites, and how each is signed in to.
--   2. Publications   one listing on one website: what was last sent, and
--                     whether something newer is waiting to go.
--   3. Coming back    a sale or price change made on the website.
--   4. The plans      "Website connection" stops being a promise.

-- ═════════════════════════════════════════════════════════════════════════════
-- 1. CONNECTIONS
-- ═════════════════════════════════════════════════════════════════════════════

create table public.connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  -- 'pet_site' is a site that takes pets for approval (worker/lib/petSite.js):
  -- it is not sent listings from here.
  kind text not null check (kind in ('woocommerce', 'wordpress', 'custom', 'pet_site')),
  name text not null check (char_length(name) between 1 and 120),
  url text not null check (url ~ '^https://' and char_length(url) <= 500),
  -- pending: started, not approved on the website yet. broken: it stopped
  -- accepting us, and waits for the store to connect it again.
  status text not null default 'pending' check (status in ('pending', 'connected', 'broken', 'disconnected')),
  -- New listings go to it by themselves.
  auto_publish boolean not null default true,
  -- What the store chose: a category, a post type.
  settings jsonb not null default '{}'::jsonb,
  -- Ours: webhook ids, how far an import has got.
  refs jsonb not null default '{}'::jsonb,
  -- Encrypted by the Worker (worker/lib/seal.js). Useless without its key.
  credentials text,
  last_error text check (char_length(last_error) <= 300),
  checked_at timestamptz,
  connected_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Connecting the same site again finds its listings where they were.
  unique (tenant_id, kind, url)
);
create trigger connections_touch before update on public.connections
  for each row execute function public.touch_updated_at();

-- As in 0056, and how many websites.
create or replace function public.tenant_usage(target uuid, p_meter text)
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
    when 'websites' then
      (select count(*)::integer from public.connections
        where tenant_id = target and kind <> 'pet_site' and status in ('connected', 'broken'))
    else
      (select coalesce(sum(quantity), 0)::integer from public.usage_events
        where tenant_id = target and meter = p_meter and created_at >= public.usage_month_start())
  end;
$$;

create function public.trg_connections_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'connected' and new.kind <> 'pet_site'
     and (tg_op = 'INSERT' or old.status not in ('connected', 'broken')) then
    perform public.enforce_level_limit(new.tenant_id, 'websites',
      'Your plan''s limit for connected websites is {n}. Disconnect one, or move to a bigger plan.');
  end if;
  return new;
end;
$$;
create trigger connections_limit before insert or update of status on public.connections
  for each row execute function public.trg_connections_limit();

create function public.trg_audit_connections()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status is distinct from old.status and new.status in ('connected', 'broken', 'disconnected') then
    perform public.write_tenant_audit(new.tenant_id, 'website.' || new.status, new.id, new.name, '{}'::jsonb,
      case when new.status <> 'broken' then new.created_by end);
  end if;
  return null;
end;
$$;
create trigger connections_audit after update on public.connections
  for each row execute function public.trg_audit_connections();

-- ═════════════════════════════════════════════════════════════════════════════
-- 2. PUBLICATIONS
-- ═════════════════════════════════════════════════════════════════════════════
--
-- This is its own queue. `wanted` goes up with every change to the listing and
-- `done` is the change the website last got, so a change made while the one
-- before it is being sent is never missed, and ten quick edits are one call.

create table public.publications (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  connection_id uuid not null references public.connections(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  -- Off: the store doesn't want this listing on this website.
  enabled boolean not null default true,
  state text not null default 'waiting'
    check (state in ('waiting', 'live', 'sold', 'hidden', 'gone', 'failed')),
  external_id text,
  external_url text,
  -- The listing as the website has it. Only what differs is sent, and what
  -- differs on the website's side is what was changed there.
  sent jsonb,
  refs jsonb not null default '{}'::jsonb,
  wanted bigint not null default 1,
  done bigint not null default 0,
  tries integer not null default 0,
  next_try_at timestamptz not null default now(),
  lease uuid,
  locked_until timestamptz,
  last_error text check (char_length(last_error) <= 300),
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (connection_id, product_id)
);
create unique index publications_external_idx on public.publications (connection_id, external_id) where external_id is not null;
create index publications_due_idx on public.publications (next_try_at) where wanted > done and state not in ('failed', 'gone');
create index publications_product_idx on public.publications (product_id);

create table public.publication_attempts (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  publication_id uuid not null references public.publications(id) on delete cascade,
  action text not null check (action in ('publish', 'update', 'availability', 'remove', 'received')),
  ok boolean not null,
  detail text check (char_length(detail) <= 300),
  created_at timestamptz not null default now()
);
create index publication_attempts_recent_idx on public.publication_attempts (publication_id, id desc);

-- Every way a listing changes comes through here: the dashboard, the bot, a
-- sale, a refund, the stock ledger. variants_changed_at is 0059's, and moves
-- when one option of a listing changes.
create function public.trg_products_publish()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if public.jsonb_changes(to_jsonb(old), to_jsonb(new), array['title', 'description', 'price', 'condition', 'images',
         'status', 'quantity_available', 'attributes', 'template_id', 'variants_changed_at']) = '{}'::jsonb then
      return null;
    end if;
    update public.publications
       set wanted = wanted + 1, tries = 0, next_try_at = now(),
           state = case when state = 'failed' then 'waiting' else state end
     where product_id = new.id and enabled;
  end if;
  -- Only a listing that is new. Editing an old one that the store never sent
  -- doesn't put it on the website.
  if new.status = 'active' and (tg_op = 'INSERT' or old.status = 'draft') then
    insert into public.publications (tenant_id, connection_id, product_id)
    select new.tenant_id, c.id, new.id from public.connections c
     where c.tenant_id = new.tenant_id and c.status in ('connected', 'broken') and c.auto_publish and c.kind <> 'pet_site'
    on conflict (connection_id, product_id) do nothing;
  end if;
  return null;
exception when others then
  -- A sale must not fail because its website update did.
  raise warning 'publications: % not queued: %', new.id, sqlerrm;
  return null;
end;
$$;
create trigger products_publish after insert or update on public.products
  for each row execute function public.trg_products_publish();

-- The next ones to send, each to one runner. Nothing for a store that is
-- paused, or whose plan no longer has websites.
create function public.claim_publications(p_limit integer default 1, p_lease_seconds integer default 180)
returns setof public.publications
language sql
set search_path = public, pg_temp
as $$
  update public.publications p
     set lease = gen_random_uuid(), locked_until = now() + make_interval(secs => p_lease_seconds)
   where p.id in (
     select d.id from public.publications d
       join public.connections c on c.id = d.connection_id and c.status = 'connected'
       join public.tenants t on t.id = d.tenant_id and t.status = 'active' and t.billing_status <> 'paused'
      where d.wanted > d.done and d.state not in ('failed', 'gone') and d.next_try_at <= now()
        and (d.locked_until is null or d.locked_until < now())
        and exists (select 1 from public.tenant_features f
                     where f.tenant_id = d.tenant_id and f.flag = 'catalog_sync' and f.enabled)
      order by d.next_try_at, d.created_at
      limit p_limit
      for update of d skip locked)
  returning p.*;
$$;

-- p_patch: any of state, external_id, external_url, sent, refs, enabled.
-- p_error: what went wrong; p_retry false gives up until the listing changes
-- or somebody presses Try again. Waits 1, 5, 15, 60, 240, 720 minutes.
create function public.finish_publication(p_id uuid, p_lease uuid, p_seen bigint, p_patch jsonb default '{}'::jsonb,
  p_action text default null, p_detail text default null, p_error text default null, p_retry boolean default true)
returns text
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v public.publications;
  v_waits integer[] := array[1, 5, 15, 60, 240, 720];
  v_give_up boolean;
begin
  select * into v from public.publications where id = p_id and lease = p_lease for update;
  if not found then return null; end if;
  v_give_up := p_error is not null and (not p_retry or v.tries >= array_length(v_waits, 1));
  update public.publications set
    external_id = case when p_patch ? 'external_id' then p_patch->>'external_id' else v.external_id end,
    external_url = case when p_patch ? 'external_url' then p_patch->>'external_url' else v.external_url end,
    sent = case when p_patch ? 'sent' then nullif(p_patch->'sent', 'null'::jsonb) else v.sent end,
    refs = case when p_patch ? 'refs' then p_patch->'refs' else v.refs end,
    enabled = coalesce((p_patch->>'enabled')::boolean, v.enabled),
    state = case when v_give_up then 'failed' else coalesce(p_patch->>'state', v.state) end,
    done = case when p_error is null then greatest(v.done, p_seen) else v.done end,
    tries = case when p_error is null then 0 else v.tries + 1 end,
    next_try_at = case when p_error is null then now() else now() + make_interval(mins => v_waits[least(v.tries + 1, 6)]) end,
    last_error = left(p_error, 300),
    synced_at = case when p_error is null then now() else v.synced_at end,
    lease = null, locked_until = null
  where id = p_id
  returning state into v.state;
  if p_action is not null then
    insert into public.publication_attempts (tenant_id, publication_id, action, ok, detail)
    values (v.tenant_id, p_id, p_action, p_error is null, left(coalesce(p_error, p_detail), 300));
  end if;
  return v.state;
end;
$$;

-- Puts listings on a website, or takes them off. p_products null: every live
-- one. One deleted on the website is made again.
create function public.set_publications(p_tenant uuid, p_connection uuid, p_products uuid[], p_on boolean)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  if not exists (select 1 from public.connections where id = p_connection and tenant_id = p_tenant and kind <> 'pet_site') then
    raise exception using errcode = 'PT404', message = 'No such website';
  end if;
  if p_on then
    insert into public.publications as p (tenant_id, connection_id, product_id)
    select p_tenant, p_connection, i.id from public.products i
     where i.tenant_id = p_tenant and i.status = 'active' and (p_products is null or i.id = any(p_products))
    on conflict (connection_id, product_id) do update set
      enabled = true, wanted = p.wanted + 1, tries = 0, next_try_at = now(),
      external_id = case when p.state = 'gone' then null else p.external_id end,
      sent = case when p.state = 'gone' then null else p.sent end,
      state = case when p.state in ('gone', 'failed') then 'waiting' else p.state end
    -- "All" is for what isn't there yet, and never undoes a choice made for one.
    where p_products is not null;
  else
    update public.publications set enabled = false, wanted = wanted + 1, tries = 0, next_try_at = now(),
           state = case when state = 'failed' then 'waiting' else state end
     where tenant_id = p_tenant and connection_id = p_connection and product_id = any(p_products) and enabled;
  end if;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 3. COMING BACK
-- ═════════════════════════════════════════════════════════════════════════════

-- The website says something changed there: look at these soon. Null: all.
create function public.recheck_publications(p_connection uuid, p_external text[] default null)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  update public.publications set wanted = wanted + 1, tries = 0, next_try_at = now(),
         state = case when state = 'failed' then 'waiting' else state end
   where connection_id = p_connection and external_id is not null and enabled and state <> 'gone'
     and (p_external is null or external_id = any(p_external));
  get diagnostics n = row_count;
  return n;
end;
$$;

-- What was changed on the website, put on the listing together with the note
-- that we have seen it: either both are saved or neither, so a sale there is
-- never taken off twice. p_price only lands if the listing still has the
-- price the website had before.
create function public.receive_publication(p_id uuid, p_lease uuid, p_sent jsonb, p_delta integer default 0,
  p_price numeric default null, p_price_was numeric default null, p_detail text default null)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v public.publications;
  v_have integer;
  v_options boolean;
  v_take integer;
begin
  select * into v from public.publications where id = p_id and lease = p_lease for update;
  if not found then return false; end if;
  perform set_config('app.source', 'system', true);
  if p_price is not null then
    update public.products set price = p_price where id = v.product_id and price = p_price_was;
  end if;
  if coalesce(p_delta, 0) <> 0 then
    select quantity_available, variant_label is not null into v_have, v_options
      from public.products where id = v.product_id for update;
    -- Sold there and here at once: what is left is nothing, not less.
    p_delta := greatest(p_delta, -v_have);
    begin
      -- The website doesn't know which option it sold, so it comes out of the
      -- ones there are most of, one after another.
      while p_delta < 0 loop
        v_take := p_delta;
        if v_options then
          select greatest(p_delta, -max(quantity)) into v_take from public.product_variants where product_id = v.product_id;
        end if;
        exit when coalesce(v_take, 0) = 0;
        perform public.adjust_stock(p_tenant => v.tenant_id, p_product => v.product_id, p_delta => v_take,
          p_reason => 'sale', p_source => 'website', p_ref => 'site:' || p_lease || ':' || p_delta);
        p_delta := p_delta - v_take;
      end loop;
      if p_delta > 0 then
        perform public.adjust_stock(p_tenant => v.tenant_id, p_product => v.product_id, p_delta => p_delta,
          p_reason => 'count', p_source => 'website', p_ref => 'site:' || p_lease);
      end if;
    exception when sqlstate 'PT409' then
      -- More of an option we can't tell, or one listing too many for the plan.
      -- Ours stands, and goes back to the website.
      p_detail := 'Stock changed on the website, but not here: ' || sqlerrm;
    end;
  end if;
  update public.publications set sent = p_sent where id = p_id;
  insert into public.publication_attempts (tenant_id, publication_id, action, ok, detail)
  values (v.tenant_id, p_id, 'received', true, left(p_detail, 300));
  return true;
end;
$$;

-- A product that was on the website first: the listing and its link together.
-- p_product: one the store already lists, to link instead of making another.
create function public.link_website_product(p_connection uuid, p_external text, p_url text, p_sent jsonb, p_refs jsonb,
  p_fields jsonb default null, p_product uuid default null, p_actor uuid default null)
returns uuid
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid;
  v_product uuid := p_product;
  v_state text;
begin
  select tenant_id into v_tenant from public.connections where id = p_connection for share;
  if v_tenant is null then raise exception using errcode = 'PT404', message = 'No such website'; end if;
  if exists (select 1 from public.publications where connection_id = p_connection and external_id = p_external) then
    return null;
  end if;
  if v_product is null then
    v_product := (public.save_listing(v_tenant, p_fields, null, p_actor, 'dashboard')->>'id')::uuid;
  elsif not exists (select 1 from public.products where id = v_product and tenant_id = v_tenant) then
    raise exception using errcode = 'PT404', message = 'No such listing';
  end if;
  v_state := case when coalesce((p_sent->>'quantity')::integer, 0) > 0 then 'live' else 'sold' end;
  insert into public.publications as p
    (tenant_id, connection_id, product_id, external_id, external_url, sent, refs, state, wanted, done, synced_at)
  values (v_tenant, p_connection, v_product, p_external, p_url, p_sent, p_refs, v_state, 1, 1, now())
  on conflict (connection_id, product_id) do update set
    external_id = excluded.external_id, external_url = excluded.external_url, sent = excluded.sent, refs = excluded.refs,
    state = excluded.state, done = p.wanted, synced_at = now()
  where p.external_id is null;
  return v_product;
end;
$$;

-- How each website is doing, for its card.
create function public.website_counts(p_tenant uuid)
returns table (connection_id uuid, state text, waiting boolean, n bigint)
language sql
stable
set search_path = public, pg_temp
as $$
  select p.connection_id, p.state, p.wanted > p.done and p.state not in ('failed', 'gone'), count(*)
    from public.publications p where p.tenant_id = p_tenant group by 1, 2, 3;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 4. THE PLANS
-- ═════════════════════════════════════════════════════════════════════════════

update public.features set name = 'Website connection', status = 'live' where key = 'catalog_sync';
update public.meters set status = 'live' where key = 'websites';

-- Business already has the feature; Connect is for nothing else. Words an
-- admin has changed since are left alone.
update public.plans set coming_soon = 'TikTok posting', highlights = highlights || 'Your own website kept up to date'::text
 where id = 'business' and coming_soon = 'TikTok posting and WooCommerce sync';
update public.plans set coming_soon = null, highlights = highlights || 'Your own website kept up to date'::text
 where id = 'connect' and coming_soon = 'Website connection';
insert into public.plan_features (plan, feature) select id, 'catalog_sync' from public.plans where id = 'connect' on conflict do nothing;
insert into public.plan_limits (plan, meter, allowance) select id, 'websites', 1 from public.plans where id = 'connect' on conflict do nothing;
insert into public.addons (id, name, description, sort_order) values
  ('websites', 'Additional Website Connections', 'Connect your own website. Each unit adds one to the plan''s allowance.', 30)
on conflict do nothing;
insert into public.addon_features (addon, feature) values ('websites', 'catalog_sync') on conflict do nothing;
insert into public.addon_limits (addon, meter, extra) values ('websites', 'websites', 1) on conflict do nothing;
select public.sync_tenant_entitlements(id) from public.tenants;

-- ═════════════════════════════════════════════════════════════════════════════
-- WHO MAY READ AND CALL WHAT
-- ═════════════════════════════════════════════════════════════════════════════

-- All of it is the Worker's: the browser asks the Worker.
do $$
declare
  t text;
  f regprocedure;
begin
  foreach t in array array['connections', 'publications', 'publication_attempts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('tenant_usage', 'trg_connections_limit', 'trg_audit_connections',
      'trg_products_publish', 'claim_publications', 'finish_publication', 'set_publications', 'recheck_publications',
      'receive_publication', 'link_website_product', 'website_counts') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
