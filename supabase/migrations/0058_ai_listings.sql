-- Listings made by AI on WhatsApp, imports from a spreadsheet, and looking
-- after the WhatsApp numbers themselves.
--
-- Apply BEFORE deploying the Worker that goes with it: everything is additive,
-- and the Worker already running keeps working.
--
--   1. The switch    'ai_listing', on no plan yet: turned on store by store.
--   2. Videos        a listing can carry them.
--   3. The inbox     a seller's messages, held until the burst is over.
--   4. Imports       a spreadsheet of listings, worked through by a job.
--   5. Numbers       Vendwyze's own WhatsApp numbers, how fast each may send,
--                    and what is down.

-- ═════════════════════════════════════════════════════════════════════════════
-- 1. THE SWITCH
-- ═════════════════════════════════════════════════════════════════════════════

insert into public.features (key, name, status, sort_order) values
  ('ai_listing', 'AI listings on WhatsApp', 'live', 35);
update public.meters set status = 'live' where key = 'ai_listings';
select public.sync_tenant_entitlements(id) from public.tenants;

-- ═════════════════════════════════════════════════════════════════════════════
-- 2. VIDEOS
-- ═════════════════════════════════════════════════════════════════════════════

-- Paths in the product-videos bucket, like images in theirs.
alter table public.products add column videos text[] not null default '{}';

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-videos', 'product-videos', true, 16777216, -- 16 MiB, matching MAX_VIDEO in worker/lib/media.js
        array['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'])
on conflict (id) do nothing;

-- As for photos (0019): into the store's own folder, and insert only.
create policy "team uploads listing videos" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'product-videos'
    and (storage.foldername(name))[1] in (select id::text from public.current_tenant_ids() as id)
  );

-- save_listing (0056), with videos.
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
begin
  perform set_config('app.actor', coalesce(p_actor::text, ''), true);
  perform set_config('app.source', coalesce(p_source, ''), true);

  if p_id is null then
    v_new := jsonb_populate_record(null::public.products,
      '{"condition": "good", "images": [], "videos": [], "quantity_available": 1, "status": "active", "allow_negotiation": false, "attributes": {}}'::jsonb || p_fields);
    insert into public.products (tenant_id, title, description, category, condition, price, images, videos, quantity_available,
      status, allow_negotiation, min_discount_pct, template_id, template_version, attributes)
    values (p_tenant, v_new.title, v_new.description, v_new.category, v_new.condition, v_new.price, v_new.images, v_new.videos,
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
      price = v_new.price, images = v_new.images, videos = v_new.videos, quantity_available = v_new.quantity_available,
      status = v_new.status, allow_negotiation = v_new.allow_negotiation, min_discount_pct = v_new.min_discount_pct,
      sold_at = v_new.sold_at, template_id = v_new.template_id, template_version = v_new.template_version,
      attributes = v_new.attributes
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

-- The public product page shows them. A new column in the answer means making
-- the function again.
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
  attributes jsonb,
  videos text[]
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
                from jsonb_array_elements(f.shown) x where p.attributes ? (x->>'key')), '{}'::jsonb),
    p.videos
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
revoke execute on function public.public_product(text) from public;
grant execute on function public.public_product(text) to anon, authenticated, service_role;

-- ═════════════════════════════════════════════════════════════════════════════
-- 3. THE INBOX
-- ═════════════════════════════════════════════════════════════════════════════
--
-- Three photos and a voice note arrive as four webhooks at the same moment,
-- and mean one thing. Each is put here; whoever finds the chat quiet takes the
-- lot and answers once (worker/routes/aiBot.js). If that one dies, the minute
-- cron takes them when the lease runs out.

create table public.bot_inbox (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  chat_id text not null,
  -- The number it came in on, which is the one that answers.
  session text not null,
  external_id text not null unique,
  kind text not null check (kind in ('text', 'image', 'audio', 'video', 'other')),
  body text,
  media_url text,
  mimetype text,
  -- WhatsApp's own send time: webhooks don't arrive in order.
  sent_at timestamptz not null default now(),
  received_at timestamptz not null default now(),
  claim uuid,
  claimed_at timestamptz,
  attempts integer not null default 0,
  done_at timestamptz
);
create index bot_inbox_open_idx on public.bot_inbox (tenant_id, chat_id) where done_at is null;
create index bot_inbox_done_idx on public.bot_inbox (done_at) where done_at is not null;

-- Every open message of a chat, to one caller, once it has been quiet for
-- p_quiet_ms. Nothing while somebody else is answering. Messages that have
-- killed three answers are given up on.
create function public.claim_bot_turn(p_tenant uuid, p_chat text, p_quiet_ms integer, p_lease_seconds integer default 150)
returns setof public.bot_inbox
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_claim uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtextextended(p_tenant::text || ':' || p_chat, 1));
  update public.bot_inbox set done_at = now()
   where tenant_id = p_tenant and chat_id = p_chat and done_at is null and attempts >= 3
     and claimed_at < now() - make_interval(secs => p_lease_seconds);
  if exists (
    select 1 from public.bot_inbox
     where tenant_id = p_tenant and chat_id = p_chat and done_at is null
       and (claimed_at >= now() - make_interval(secs => p_lease_seconds)
            or (claimed_at is null and received_at > now() - make_interval(secs => p_quiet_ms / 1000.0)))
  ) then
    return;
  end if;
  return query
  with taken as (
    update public.bot_inbox set claim = v_claim, claimed_at = now(), attempts = attempts + 1
     where tenant_id = p_tenant and chat_id = p_chat and done_at is null
    returning *)
  select * from taken order by sent_at, id;
end;
$$;

-- Chats with messages nobody has answered: their Worker died.
create function public.waiting_bot_chats(p_limit integer default 10)
returns table (tenant_id uuid, chat_id text)
language sql
stable
set search_path = public, pg_temp
as $$
  select i.tenant_id, i.chat_id from public.bot_inbox i
   where i.done_at is null and i.received_at < now() - interval '45 seconds'
   group by 1, 2
  having coalesce(max(i.claimed_at), '-infinity') < now() - interval '150 seconds'
   order by min(i.received_at) limit p_limit;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 4. IMPORTS
-- ═════════════════════════════════════════════════════════════════════════════

create table public.import_batches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  created_by uuid,
  file_name text check (char_length(file_name) <= 200),
  template_id uuid references public.listing_templates(id),
  status text not null default 'running' check (status in ('running', 'done')),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index import_batches_recent_idx on public.import_batches (tenant_id, created_at desc);

create table public.import_rows (
  id bigint generated always as identity primary key,
  batch_id uuid not null references public.import_batches(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  -- Its line in the file, so a problem can be found there.
  line integer not null,
  fields jsonb not null,
  photo_urls text[] not null default '{}',
  status text not null default 'queued' check (status in ('queued', 'live', 'draft', 'failed')),
  note text,
  product_id uuid references public.products(id) on delete set null
);
create index import_rows_batch_idx on public.import_rows (batch_id, status, line);

-- The file, its rows and the job that works through them, together.
create function public.start_import(p_tenant uuid, p_actor uuid, p_file text, p_template uuid, p_rows jsonb)
returns uuid
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.import_batches (tenant_id, created_by, file_name, template_id)
  values (p_tenant, p_actor, left(p_file, 200), p_template) returning id into v_id;
  insert into public.import_rows (batch_id, tenant_id, line, fields, photo_urls)
  select v_id, p_tenant, (r->>'line')::integer, r->'fields',
         array(select jsonb_array_elements_text(coalesce(r->'photo_urls', '[]'::jsonb)))
    from jsonb_array_elements(p_rows) r;
  perform public.enqueue_job('import.run', p_tenant, jsonb_build_object('batch_id', v_id), 'import:' || v_id);
  return v_id;
end;
$$;

-- One row becomes one listing, once: the row is locked, and a row already
-- dealt with is left alone.
create function public.finish_import_row(p_row bigint, p_fields jsonb, p_actor uuid, p_note text default null)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.import_rows;
  v_product jsonb;
begin
  select * into v_row from public.import_rows where id = p_row for update;
  if not found or v_row.status <> 'queued' then return; end if;
  if p_fields is not null then
    v_product := public.save_listing(v_row.tenant_id, p_fields, null, p_actor, 'dashboard');
  end if;
  update public.import_rows set
    status = case when p_fields is null then 'failed' when v_product->>'status' = 'active' then 'live' else 'draft' end,
    note = left(p_note, 300), product_id = (v_product->>'id')::uuid
  where id = p_row;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- 5. WHATSAPP NUMBERS
-- ═════════════════════════════════════════════════════════════════════════════

-- Vendwyze's own numbers. Stores list through the active one; the others are
-- spares, and moving to one is a change here, not a deploy.
create table public.platform_numbers (
  session text primary key check (session ~ '^[a-z0-9][a-z0-9_-]{1,50}$'),
  label text not null check (char_length(label) between 1 and 60),
  phone text check (phone ~ '^\d{10,15}$'),
  active boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index platform_numbers_one_active on public.platform_numbers (active) where active;
insert into public.platform_numbers (session, label, phone, active)
values ('ut-platform', 'Main number', '2348154765611', true);

create function public.use_platform_number(p_session text)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from public.platform_numbers where session = p_session and phone is not null) then
    raise exception using errcode = 'PT404', message = 'No such number';
  end if;
  update public.platform_numbers set active = false where active and session <> p_session;
  update public.platform_numbers set active = true where session = p_session;
end;
$$;

create table public.whatsapp_settings (
  only_row boolean primary key default true check (only_row),
  -- Who is told when something goes down.
  alert_phone text check (alert_phone ~ '^\d{10,15}$'),
  -- Messages a day, from each number, to people who have never written to it.
  cold_daily_cap integer not null default 20 check (cold_daily_cap between 0 and 1000)
);
insert into public.whatsapp_settings default values;

-- When each number may next send.
create table public.whatsapp_pace (
  session text primary key,
  next_at timestamptz not null default now(),
  next_cold_at timestamptz not null default now(),
  cold_day date,
  cold_sent integer not null default 0
);

-- Books the next moment this number may send, and says how long that is from
-- now. A cold message (to somebody who hasn't written first) waits longer,
-- and is refused once the day's are used up.
create function public.whatsapp_send_slot(p_session text, p_gap_ms integer, p_cold boolean default false)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.whatsapp_pace;
  v_today date := (now() at time zone 'Africa/Lagos')::date;
  v_at timestamptz;
begin
  insert into public.whatsapp_pace (session) values (p_session) on conflict do nothing;
  select * into v_row from public.whatsapp_pace where session = p_session for update;
  if p_cold then
    if v_row.cold_day is distinct from v_today then v_row.cold_sent := 0; end if;
    if v_row.cold_sent >= (select cold_daily_cap from public.whatsapp_settings) then
      return jsonb_build_object('refused', true);
    end if;
    v_at := greatest(now(), v_row.next_cold_at);
    update public.whatsapp_pace set next_cold_at = v_at + make_interval(secs => p_gap_ms / 1000.0),
      cold_day = v_today, cold_sent = v_row.cold_sent + 1 where session = p_session;
  else
    v_at := greatest(now(), v_row.next_at);
    update public.whatsapp_pace set next_at = v_at + make_interval(secs => p_gap_ms / 1000.0) where session = p_session;
  end if;
  return jsonb_build_object('wait_ms', ceil(extract(epoch from v_at - now()) * 1000)::integer);
end;
$$;

-- What is down, and who has been told. 'whatsapp:<session>' or 'openai'.
create table public.service_health (
  key text primary key,
  tenant_id uuid references public.tenants(id) on delete cascade,
  ok boolean not null default true,
  detail text check (char_length(detail) <= 300),
  down_since timestamptz,
  alerted_at timestamptz,
  checked_at timestamptz not null default now()
);

-- Numbers already down today are recorded as known, so the first check after
-- the deploy doesn't message stores about something weeks old. Vendwyze's own
-- number is left out: that one should be heard about.
insert into public.service_health (key, tenant_id, ok, detail, down_since, alerted_at)
select 'whatsapp:' || waha_session, id, false, waha_status, now(), now()
  from public.tenants where waha_session is not null and waha_status is distinct from 'WORKING';

-- ═════════════════════════════════════════════════════════════════════════════
-- WHO MAY READ AND CALL WHAT
-- ═════════════════════════════════════════════════════════════════════════════

-- All of it is the Worker's: the browser asks the Worker.
do $$
declare
  t text;
  f regprocedure;
begin
  foreach t in array array['bot_inbox', 'import_batches', 'import_rows', 'platform_numbers', 'whatsapp_settings',
    'whatsapp_pace', 'service_health'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('claim_bot_turn', 'waiting_bot_chats', 'start_import',
      'finish_import_row', 'use_platform_number', 'whatsapp_send_slot', 'save_listing') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
