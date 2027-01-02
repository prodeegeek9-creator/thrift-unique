-- Inventory: a history of every stock change, options (sizes, colours) each
-- with their own stock, and a warning when something is running low.
--
-- Apply BEFORE deploying the Worker that goes with it: everything is additive,
-- and the Worker already running keeps working.
--
--   1. Options      product_variants. products.quantity_available stays what
--                   every reader uses: with options, it is their total.
--   2. The ledger   inventory_movements, written by triggers, so that whatever
--                   changes a number leaves a line. The lines of a listing
--                   always add up to products.quantity_available.
--   3. Low stock    stock_alerts, and a job that tells the store.
--   4. Changing it  save_listing (an edit), take_stock and return_stock (an
--                   order), adjust_stock (everything else, websites included).
--
-- Any change to an option also updates its products row, so one trigger on
-- products sees every change of stock, price and status.

-- ═════════════════════════════════════════════════════════════════════════════
-- 1. OPTIONS
-- ═════════════════════════════════════════════════════════════════════════════

alter table public.products
  -- What the options differ by: "Size", "Colour". Null without options.
  add column variant_label text check (char_length(variant_label) between 1 and 30),
  -- Warn at this many left. Null: the store's own setting.
  add column low_stock_at integer check (low_stock_at between 0 and 9999),
  -- The highest option number given out.
  add column last_variant_number integer not null default 0,
  -- Moves when any option's stock, price or name does, even if the total
  -- doesn't.
  add column variants_changed_at timestamptz;

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  -- What a buyer or the seller types to mean this one (BUY K7M2 2). Given out
  -- once for each listing, so an old link never comes to mean another option.
  number integer not null check (number > 0),
  name text not null check (char_length(name) between 1 and 60),
  -- Null: the listing's price.
  price numeric(12, 2) check (price > 0),
  quantity integer not null default 0 check (quantity between 0 and 9999),
  created_at timestamptz not null default now(),
  unique (product_id, number)
);
create index product_variants_tenant_idx on public.product_variants (tenant_id);

-- Which one was bought. The name is kept: the option may be renamed or removed.
alter table public.orders
  add column variant_id uuid,
  add column variant_name text;

-- ═════════════════════════════════════════════════════════════════════════════
-- 2. THE LEDGER
-- ═════════════════════════════════════════════════════════════════════════════

create table public.inventory_movements (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  -- No foreign key: the line outlives the option.
  variant_id uuid,
  variant_name text,
  delta integer not null check (delta <> 0),
  -- How many of this listing (or this option) there were afterwards.
  balance integer not null,
  reason text not null check (reason in (
    'opening',  -- there when it was listed, or when this history began
    'sale',     -- an order
    'refund',   -- an order given back
    'sold',     -- the seller says it sold somewhere else
    'restock',  -- more came in
    'count',    -- the seller corrected the number
    'options',  -- moved into options, or an option was removed
    'other'
  )),
  source text not null check (source in ('dashboard', 'whatsapp', 'admin', 'system', 'website')),
  actor uuid,
  order_id uuid,
  -- The caller's name for this change. The same one twice is applied once.
  ref text,
  created_at timestamptz not null default now()
);
create index inventory_movements_product_idx on public.inventory_movements (product_id, id desc);
create index inventory_movements_tenant_idx on public.inventory_movements (tenant_id, id desc);
create unique index inventory_movements_ref_idx on public.inventory_movements (tenant_id, ref) where ref is not null;

create function public.inventory_movements_is_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- A listing or a store being deleted takes its lines with it.
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  raise exception 'inventory_movements is append-only (attempted %)', tg_op;
end;
$$;
create trigger inventory_movements_no_change before update or delete on public.inventory_movements
  for each row execute function public.inventory_movements_is_append_only();

-- Who and why, for the lines the rest of this transaction writes.
create function public.stock_context(p_source text, p_actor uuid, p_reason text, p_order uuid default null, p_ref text default null)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
begin
  perform set_config('app.actor', coalesce(p_actor::text, ''), true);
  -- The activity log (0056) doesn't know 'website'.
  perform set_config('app.source', case when p_source = 'website' then 'system' else coalesce(p_source, '') end, true);
  perform set_config('app.stock_source', coalesce(p_source, ''), true);
  perform set_config('app.stock_reason', coalesce(p_reason, ''), true);
  perform set_config('app.stock_order', coalesce(p_order::text, ''), true);
  perform set_config('app.stock_ref', coalesce(p_ref, ''), true);
  perform set_config('app.stock_options', '', true);
end;
$$;

create function public.write_movement(p_tenant uuid, p_product uuid, p_variant uuid, p_variant_name text, p_delta integer, p_balance integer, p_reason text default null)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := coalesce(nullif(current_setting('app.actor', true), '')::uuid, auth.uid());
  v_ref text := nullif(current_setting('app.stock_ref', true), '');
begin
  insert into public.inventory_movements (tenant_id, product_id, variant_id, variant_name, delta, balance, reason, source, actor, order_id, ref)
  values (
    p_tenant, p_product, p_variant, p_variant_name, p_delta, p_balance,
    coalesce(p_reason, nullif(current_setting('app.stock_reason', true), ''), 'other'),
    coalesce(nullif(current_setting('app.stock_source', true), ''), nullif(current_setting('app.source', true), ''),
             case when v_actor is null then 'system' else 'dashboard' end),
    v_actor, nullif(current_setting('app.stock_order', true), '')::uuid, v_ref
  );
  -- It names one change; a second line in the same transaction is its effect.
  if v_ref is not null then perform set_config('app.stock_ref', '', true); end if;
end;
$$;

create function public.trg_variant_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    if new.quantity > 0 then
      perform public.write_movement(new.tenant_id, new.product_id, new.id, new.name, new.quantity, new.quantity, 'opening');
    end if;
  elsif tg_op = 'UPDATE' then
    if new.quantity <> old.quantity then
      perform public.write_movement(new.tenant_id, new.product_id, new.id, new.name, new.quantity - old.quantity, new.quantity);
    end if;
  -- Gone with its whole listing: nothing left to write it against.
  elsif old.quantity > 0 and exists (select 1 from public.products where id = old.product_id) then
    perform public.write_movement(old.tenant_id, old.product_id, old.id, old.name, -old.quantity, 0, 'options');
  end if;
  return null;
end;
$$;
create trigger product_variants_stock after insert or delete or update of quantity on public.product_variants
  for each row execute function public.trg_variant_stock();

-- The listing's own number. Measured against the ledger rather than the old
-- row: what its options already wrote is not written twice, and stock moving
-- into or out of options balances by itself.
create function public.trg_product_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_delta integer;
  v_options boolean;
begin
  if tg_op = 'INSERT' then
    -- save_listing() is about to add its options, which write their own.
    if new.quantity_available > 0 and coalesce(current_setting('app.stock_options', true), '') = '' then
      perform public.write_movement(new.tenant_id, new.id, null, null, new.quantity_available, new.quantity_available, 'opening');
    end if;
    return null;
  end if;
  select new.quantity_available - coalesce(sum(delta), 0) into v_delta from public.inventory_movements where product_id = new.id;
  if v_delta <> 0 then
    v_options := new.variant_label is not null or old.variant_label is not null;
    perform public.write_movement(new.tenant_id, new.id, null, null, v_delta,
      case when new.variant_label is null then new.quantity_available else 0 end, case when v_options then 'options' end);
  end if;
  return null;
end;
$$;

-- A listing that sold keeps none. Two from before stock was counted did.
update public.products set quantity_available = 0 where status = 'sold' and quantity_available > 0;
insert into public.inventory_movements (tenant_id, product_id, delta, balance, reason, source)
select tenant_id, id, quantity_available, quantity_available, 'opening', 'system'
  from public.products where quantity_available > 0;

create trigger products_stock after insert or update of quantity_available on public.products
  for each row execute function public.trg_product_stock();

-- ═════════════════════════════════════════════════════════════════════════════
-- 3. LOW STOCK
-- ═════════════════════════════════════════════════════════════════════════════

-- No row: the defaults.
create table public.inventory_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  low_stock_at integer not null default 2 check (low_stock_at between 0 and 9999),
  alert_whatsapp boolean not null default true,
  updated_at timestamptz not null default now()
);
create trigger inventory_settings_touch before update on public.inventory_settings
  for each row execute function public.touch_updated_at();

create function public.low_stock_level(p_product uuid)
returns integer
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(p.low_stock_at, s.low_stock_at, 2)
    from public.products p left join public.inventory_settings s on s.tenant_id = p.tenant_id
   where p.id = p_product;
$$;

create table public.stock_alerts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  variant_id uuid,
  variant_name text,
  kind text not null check (kind in ('low', 'out')),
  quantity integer not null,
  created_at timestamptz not null default now(),
  -- When the store was told, or when it was decided not to.
  sent_at timestamptz
);
create index stock_alerts_waiting_idx on public.stock_alerts (tenant_id) where sent_at is null;

-- A sale that takes stock down to the level, not one below it already, so each
-- drop is told once. Something there was only ever one of isn't running low
-- when it sells: that is the order notice's news.
create function public.trg_stock_alert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_level integer := public.low_stock_level(new.product_id);
  v_before integer := new.balance - new.delta;
  v_kind text;
begin
  if new.balance = 0 then
    if new.variant_id is not null or exists (
      select 1 from public.inventory_movements where product_id = new.product_id and balance > 1
    ) then v_kind := 'out'; end if;
  elsif v_before > v_level and new.balance <= v_level then
    v_kind := 'low';
  end if;
  if v_kind is null then return null; end if;

  insert into public.stock_alerts (tenant_id, product_id, variant_id, variant_name, kind, quantity)
  values (new.tenant_id, new.product_id, new.variant_id, new.variant_name, v_kind, new.balance);
  -- A minute later, so that a cart of five is one message.
  perform public.enqueue_job('stock.alert', new.tenant_id, '{}'::jsonb,
    'stock.alert:' || new.tenant_id || ':' || to_char(now(), 'YYYYMMDDHH24MI'), now() + interval '1 minute');
  return null;
exception when others then
  -- A sale must not fail because its warning did.
  raise warning 'stock_alert: not recorded: %', sqlerrm;
  return null;
end;
$$;
create trigger inventory_movements_alert after insert on public.inventory_movements
  for each row when (new.reason = 'sale') execute function public.trg_stock_alert();

-- What is running low now, for the dashboard. As whoever asks: row-level
-- security decides which stores they see.
create function public.low_stock(target uuid)
returns table (product_id uuid, variant_id uuid, variant_name text, quantity integer)
language sql
stable
set search_path = public, pg_temp
as $$
  with live as (
    select p.id, coalesce(p.low_stock_at, s.low_stock_at, 2) as level, p.quantity_available, p.variant_label
      from public.products p left join public.inventory_settings s on s.tenant_id = p.tenant_id
     where p.tenant_id = target and p.status = 'active'
  )
  select l.id, null::uuid, null::text, l.quantity_available from live l
   where l.variant_label is null and l.quantity_available <= l.level
     and exists (select 1 from public.inventory_movements m
                  where m.product_id = l.id and m.variant_id is null and m.balance > l.level)
  union all
  select l.id, v.id, v.name, v.quantity from live l join public.product_variants v on v.product_id = l.id
   where v.quantity = 0 or (v.quantity <= l.level and exists (
     select 1 from public.inventory_movements m where m.product_id = l.id and m.variant_id = v.id and m.balance > l.level));
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 4. CHANGING IT
-- ═════════════════════════════════════════════════════════════════════════════

-- More of something that had sold, unless it was somebody else's and the store
-- owes them for it: putting it back would wipe the debt (0023).
create function public.check_restock(p_product uuid)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_tenant uuid;
begin
  if exists (select 1 from public.submissions where product_id = p_product and sold_at is not null) then
    raise exception using errcode = 'PT409', hint = 'consigned',
      message = 'Somebody brought you this item and it has sold, so it can''t go back on sale. List the new one as its own item.';
  end if;
  select tenant_id into v_tenant from public.products where id = p_product;
  perform public.enforce_level_limit(v_tenant, 'active_listings',
    'Your plan''s limit for live listings is {n}. Mark some as sold, remove some, or move to a bigger plan.');
end;
$$;

-- The listing brought into line with its options: their total, off sale when
-- there are none left and back when there are, and the lowest price when every
-- option has its own.
create function public.sync_options(p_product uuid)
returns public.products
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.products;
  v_total integer;
  v_lowest numeric;
begin
  select coalesce(sum(quantity), 0), case when bool_and(price is not null) then min(price) end
    into v_total, v_lowest from public.product_variants where product_id = p_product;
  update public.products set
    quantity_available = v_total,
    variants_changed_at = now(),
    price = coalesce(v_lowest, price),
    status = case when status = 'active' and v_total = 0 then 'sold'
                  when status = 'sold' and v_total > 0 then 'active' else status end,
    sold_at = case when status = 'active' and v_total = 0 then now()
                   when status = 'sold' and v_total > 0 then null else sold_at end
  where id = p_product
  returning * into v_row;
  return v_row;
end;
$$;

-- save_listing (0058), with options. Further keys p_fields may have:
--   variants          [{ id?, name, price?, quantity?, expect? }], all of them
--                     in order; a quantity left out stays as it is. Empty: the
--                     listing has no options any more.
--   removed_variants  [id], those the person took away. One that is neither
--                     here nor in variants was added by somebody else since.
--   clear_prices      true: the listing's price goes for every option.
create or replace function public.save_listing(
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
  v_list jsonb := case when jsonb_typeof(p_fields->'variants') = 'array' then p_fields->'variants' end;
  v_item jsonb;
  v_had public.product_variants;
  v_next integer;
  v_total integer;
  v_lowest numeric;
  v_changed boolean := false;
  c_stale constant text := 'The stock changed while you were editing. Close this and open it again.';
begin
  perform public.stock_context(p_source, p_actor, case when p_fields->>'status' = 'sold' then 'sold' else 'count' end);

  if p_id is null then
    v_new := jsonb_populate_record(null::public.products,
      '{"condition": "good", "images": [], "videos": [], "quantity_available": 1, "status": "active", "allow_negotiation": false, "attributes": {}}'::jsonb || p_fields);
    if jsonb_array_length(coalesce(v_list, '[]'::jsonb)) > 0 then
      perform set_config('app.stock_options', 'yes', true);
      select coalesce(sum((x->>'quantity')::integer), 0), case when bool_and(x->>'price' is not null) then min((x->>'price')::numeric) end
        into v_new.quantity_available, v_lowest from jsonb_array_elements(v_list) x;
      v_new.price := coalesce(v_lowest, v_new.price);
      v_new.variant_label := coalesce(v_new.variant_label, 'Option');
    else
      v_new.variant_label := null;
    end if;
    insert into public.products (tenant_id, title, description, category, condition, price, images, videos, quantity_available,
      status, allow_negotiation, min_discount_pct, template_id, template_version, attributes, variant_label, low_stock_at,
      last_variant_number)
    values (p_tenant, v_new.title, v_new.description, v_new.category, v_new.condition, v_new.price, v_new.images, v_new.videos,
      v_new.quantity_available, v_new.status, v_new.allow_negotiation, v_new.min_discount_pct, v_new.template_id,
      v_new.template_version, v_new.attributes, v_new.variant_label, v_new.low_stock_at,
      jsonb_array_length(coalesce(v_list, '[]'::jsonb)))
    returning * into v_row;
    perform set_config('app.stock_options', '', true);
    insert into public.product_variants (tenant_id, product_id, number, name, price, quantity)
    select p_tenant, v_row.id, n, x->>'name', (x->>'price')::numeric, coalesce((x->>'quantity')::integer, 0)
      from jsonb_array_elements(coalesce(v_list, '[]'::jsonb)) with ordinality e(x, n);
  else
    select * into v_row from public.products where id = p_id and tenant_id = p_tenant for update;
    if not found then
      raise exception using errcode = 'PT404', message = 'No such listing';
    end if;
    if p_expect_quantity is not null and v_row.quantity_available <> p_expect_quantity then
      raise exception using errcode = 'PT409', hint = 'stock_changed', message = c_stale;
    end if;
    v_new := jsonb_populate_record(v_row, p_fields);

    if v_list is not null then
      if exists (
        select 1 from public.product_variants v where v.product_id = p_id
           and not exists (select 1 from jsonb_array_elements(v_list) x where x->>'id' = v.id::text)
           and not coalesce(p_fields->'removed_variants', '[]'::jsonb) ? v.id::text
      ) then
        raise exception using errcode = 'PT409', hint = 'stock_changed', message = c_stale;
      end if;
      v_next := v_row.last_variant_number;
      delete from public.product_variants v where v.product_id = p_id
         and not exists (select 1 from jsonb_array_elements(v_list) x where x->>'id' = v.id::text);
      v_changed := found;
      for v_item in select * from jsonb_array_elements(v_list) loop
        if v_item->>'id' is null then
          v_next := v_next + 1;
          insert into public.product_variants (tenant_id, product_id, number, name, price, quantity)
          values (p_tenant, p_id, v_next, v_item->>'name', (v_item->>'price')::numeric, coalesce((v_item->>'quantity')::integer, 0));
          v_changed := true;
        else
          select * into v_had from public.product_variants where id = (v_item->>'id')::uuid and product_id = p_id for update;
          if not found or v_had.quantity <> coalesce((v_item->>'expect')::integer, v_had.quantity) then
            raise exception using errcode = 'PT409', hint = 'stock_changed', message = c_stale;
          end if;
          v_changed := v_changed or v_had.name <> v_item->>'name' or v_had.price is distinct from (v_item->>'price')::numeric;
          update public.product_variants set name = v_item->>'name', price = (v_item->>'price')::numeric,
            quantity = coalesce((v_item->>'quantity')::integer, quantity)
          where id = v_had.id;
        end if;
      end loop;
    end if;
    if p_fields->>'clear_prices' = 'true' then
      update public.product_variants set price = null where product_id = p_id and price is not null;
      v_changed := v_changed or found;
    end if;

    if exists (select 1 from public.product_variants where product_id = p_id) then
      if v_new.status = 'sold' and v_row.status <> 'sold' then
        update public.product_variants set quantity = 0 where product_id = p_id and quantity > 0;
      end if;
      select sum(quantity), case when bool_and(price is not null) then min(price) end
        into v_total, v_lowest from public.product_variants where product_id = p_id;
      v_new.quantity_available := v_total;
      v_new.price := coalesce(v_lowest, v_new.price);
      v_new.variant_label := coalesce(v_new.variant_label, 'Option');
      if v_new.status = 'active' and v_total = 0 then
        v_new.status := 'sold';
        v_new.sold_at := now();
      elsif v_new.status = 'sold' and v_row.status = 'sold' and v_total > 0 then
        perform public.check_restock(p_id);
        v_new.status := 'active';
        v_new.sold_at := null;
      end if;
    else
      v_new.variant_label := null;
    end if;

    update public.products set
      title = v_new.title, description = v_new.description, category = v_new.category, condition = v_new.condition,
      price = v_new.price, images = v_new.images, videos = v_new.videos, quantity_available = v_new.quantity_available,
      status = v_new.status, allow_negotiation = v_new.allow_negotiation, min_discount_pct = v_new.min_discount_pct,
      sold_at = v_new.sold_at, template_id = v_new.template_id, template_version = v_new.template_version,
      attributes = v_new.attributes, variant_label = v_new.variant_label, low_stock_at = v_new.low_stock_at,
      last_variant_number = coalesce(v_next, last_variant_number),
      variants_changed_at = case when v_list is not null or v_changed or v_total is not null and v_new.status <> v_row.status
                                 then now() else variants_changed_at end
    where id = p_id
    returning * into v_row;
    if v_changed then
      perform public.write_tenant_audit(p_tenant, 'listing.options', p_id, v_row.title, '{}'::jsonb);
    end if;
  end if;

  for v_job in select * from jsonb_array_elements(coalesce(p_jobs, '[]'::jsonb)) loop
    perform public.enqueue_job(v_job->>'kind', p_tenant,
      coalesce(v_job->'payload', '{}'::jsonb) || jsonb_build_object('product_id', v_row.id),
      (v_job->>'kind') || ':' || v_row.id, now(), coalesce((v_job->>'max_attempts')::integer, 5));
  end loop;

  return to_jsonb(v_row);
end;
$$;

-- One out of stock for a payment that has arrived. The listing comes off sale
-- only when that was the last one.
--
-- The last one is this payment's if the reservation is its own (p_ref), or if
-- nobody else is paying for it right now. With more in stock a payment always
-- gets one, and somebody else's reservation is left alone: there is still one
-- for them. False when there is none to give, which is a second payment for
-- one item. Asked again for the same order, it gives the same answer.
create function public.take_stock(p_tenant uuid, p_product uuid, p_ref text, p_order uuid default null, p_variant uuid default null)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.products;
  v_option public.product_variants;
  v_done boolean;
  v_left integer;
  v_theirs boolean;
begin
  select * into v_row from public.products where id = p_product and tenant_id = p_tenant for update;
  if p_order is not null then
    select stock_taken into v_done from public.orders where id = p_order and tenant_id = p_tenant;
    if v_done is not null then return v_done; end if;
  end if;

  v_left := -1;
  if v_row.status = 'active' then
    if exists (select 1 from public.product_variants where product_id = p_product) then
      -- An order from before the listing had options says none: it gets
      -- whichever there is most of.
      select * into v_option from public.product_variants
       where product_id = p_product and (p_variant is null or id = p_variant)
       order by quantity desc, number limit 1 for update;
      v_left := coalesce(v_option.quantity, 0) - 1;
    elsif p_variant is null then
      v_left := v_row.quantity_available - 1;
    end if;
  end if;

  v_theirs := v_row.held_by_ref is distinct from p_ref and v_row.held_until > now();
  if v_theirs and v_left = 0 and v_option.id is not null then
    -- Paying for another option is no claim on this one.
    v_theirs := exists (
      select 1 from public.orders
       where product_id = p_product and tenant_id = p_tenant and status = 'awaiting_payment'
         and (variant_id = v_option.id or variant_id is null)
         and (payment_ref = v_row.held_by_ref or starts_with(payment_ref, v_row.held_by_ref || '_')));
    if v_theirs then v_left := -1; end if;
  elsif v_theirs and v_left = 0 then
    v_left := -1;
  end if;

  if v_left >= 0 then
    perform public.stock_context(null, null, 'sale', p_order);
    if v_option.id is not null then
      update public.product_variants set quantity = v_left where id = v_option.id;
      perform public.sync_options(p_product);
    else
      update public.products set
        quantity_available = v_left,
        status = case when v_left = 0 then 'sold' else status end,
        sold_at = case when v_left = 0 then now() else sold_at end
      where id = p_product;
    end if;
    -- Released by whoever held it, or lapsed.
    update public.products set held_by_ref = null, held_by_buyer = null, held_until = null
     where id = p_product and held_by_ref is not null
       and (held_by_ref = p_ref or held_until <= now() or held_until is null);
  end if;
  if p_order is not null then
    update public.orders set stock_taken = v_left >= 0 where id = p_order and tenant_id = p_tenant;
  end if;
  return v_left >= 0;
end;
$$;

-- One back, for a refunded order that had taken one. A listing that had sold
-- out goes back on sale; one the store has removed is left alone, and so is an
-- option that is gone.
create function public.return_stock(p_tenant uuid, p_order uuid)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_row public.products;
  v_option uuid;
begin
  select product_id into v_order.product_id from public.orders where id = p_order and tenant_id = p_tenant;
  select * into v_row from public.products where id = v_order.product_id and tenant_id = p_tenant for update;
  select * into v_order from public.orders where id = p_order and tenant_id = p_tenant for update;
  if v_order.stock_taken is not true or v_row.id is null or v_row.status not in ('active', 'sold') then return false; end if;

  -- The option it came out of, which the ledger knows even when the order
  -- didn't name one.
  select variant_id into v_option from public.inventory_movements
   where product_id = v_row.id and order_id = p_order and reason = 'sale' order by id desc limit 1;
  v_option := coalesce(v_option, v_order.variant_id);

  perform public.stock_context(null, null, 'refund', p_order);
  if exists (select 1 from public.product_variants where product_id = v_row.id) then
    update public.product_variants set quantity = quantity + 1 where id = v_option and product_id = v_row.id;
    if not found then return false; end if;
    perform public.sync_options(v_row.id);
  else
    if v_option is not null then return false; end if;
    update public.products set quantity_available = quantity_available + 1, status = 'active', sold_at = null where id = v_row.id;
  end if;
  -- It has none out any more, so a second refund puts nothing back.
  update public.orders set stock_taken = false where id = p_order;
  return true;
end;
$$;

-- Any other change of stock: p_delta more (or fewer), or p_set exactly. Never
-- below none. At none a live listing comes off sale; above it a sold-out one
-- goes back on.
--   p_expect  the number the person was looking at, refused if it has moved
--   p_ref     names this change, so that a retry of it does nothing
create function public.adjust_stock(
  p_tenant uuid,
  p_product uuid,
  p_variant uuid default null,
  p_delta integer default null,
  p_set integer default null,
  p_reason text default 'count',
  p_actor uuid default null,
  p_source text default 'dashboard',
  p_expect integer default null,
  p_ref text default null
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.products;
  v_option public.product_variants;
  v_had integer;
  v_now integer;
begin
  if (p_delta is null) = (p_set is null) then raise exception 'adjust_stock needs p_delta or p_set'; end if;
  select * into v_row from public.products where id = p_product and tenant_id = p_tenant for update;
  if not found then raise exception using errcode = 'PT404', message = 'No such listing'; end if;
  if p_ref is not null and exists (select 1 from public.inventory_movements where tenant_id = p_tenant and ref = p_ref) then
    return to_jsonb(v_row) || '{"repeat": true}'::jsonb;
  end if;

  v_had := v_row.quantity_available;
  if exists (select 1 from public.product_variants where product_id = p_product) then
    -- A sale that doesn't say which comes out of whichever there is most of.
    select * into v_option from public.product_variants
     where product_id = p_product and (id = p_variant or (p_variant is null and p_reason = 'sale'))
     order by quantity desc, number limit 1 for update;
    if v_option.id is null then
      raise exception using errcode = 'PT409', hint = 'pick_option', message = 'This listing comes in options. Say which one.';
    end if;
    v_had := v_option.quantity;
  elsif p_variant is not null then
    raise exception using errcode = 'PT409', hint = 'stock_changed', message = 'That option is no longer there. Close this and open it again.';
  end if;
  if p_expect is not null and p_expect <> v_had then
    raise exception using errcode = 'PT409', hint = 'stock_changed', message = 'The stock has changed since. Look again and try once more.';
  end if;

  v_now := least(greatest(coalesce(p_set, v_had + p_delta), 0), 9999);
  if v_now = v_had then return to_jsonb(v_row); end if;
  if v_row.status = 'sold' and v_now > 0 and p_reason <> 'refund' then perform public.check_restock(p_product); end if;

  perform public.stock_context(p_source, p_actor, p_reason, null, p_ref);
  if v_option.id is not null then
    update public.product_variants set quantity = v_now where id = v_option.id;
    v_row := public.sync_options(p_product);
  else
    update public.products set
      quantity_available = v_now,
      status = case when status = 'active' and v_now = 0 then 'sold' when status = 'sold' and v_now > 0 then 'active' else status end,
      sold_at = case when status = 'active' and v_now = 0 then now() when status = 'sold' and v_now > 0 then null else sold_at end
    where id = p_product
    returning * into v_row;
  end if;
  return to_jsonb(v_row);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- WHAT A BUYER SEES
-- ═════════════════════════════════════════════════════════════════════════════

-- The options of one live listing, without saying how many there are. A
-- function of its own beside public_product().
create function public.public_variants(code text)
returns table (label text, number integer, name text, price numeric, available boolean)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.variant_label, v.number, v.name, coalesce(v.price, p.price), v.quantity > 0
    from public.products p
    join public.tenants t on t.id = p.tenant_id
    join public.product_variants v on v.product_id = p.id
   where p.public_code = upper(code) and p.status = 'active' and t.status = 'active' and t.billing_status <> 'paused'
   order by v.number;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- WHO MAY READ AND CALL WHAT
-- ═════════════════════════════════════════════════════════════════════════════

do $$
declare
  t text;
  f regprocedure;
begin
  foreach t in array array['product_variants', 'inventory_movements', 'inventory_settings', 'stock_alerts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  -- The store's team reads these; only the Worker writes them.
  foreach t in array array['product_variants', 'inventory_movements', 'inventory_settings'] loop
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy "team reads" on public.%I for select to authenticated using (tenant_id in (select public.current_tenant_ids()))', t);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('inventory_movements_is_append_only', 'stock_context', 'write_movement',
      'trg_variant_stock', 'trg_product_stock', 'low_stock_level', 'trg_stock_alert', 'low_stock', 'check_restock',
      'sync_options', 'save_listing', 'take_stock', 'return_stock', 'adjust_stock', 'public_variants') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
grant execute on function public.low_stock(uuid) to authenticated;
grant execute on function public.public_variants(text) to anon, authenticated;

notify pgrst, 'reload schema';
