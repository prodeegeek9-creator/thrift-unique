-- A store's own web address (www.adasthrift.com), served by Cloudflare for
-- SaaS from the same Worker. Additive, and off until the Worker is given a
-- Cloudflare zone and token (README, "A store's own domain").
--
-- The proof that a store controls an address is the record itself: each store
-- is given a target of its own (<slug>.stores.vendwyze.com), and nothing is
-- served until the address points at that one. So several stores may be
-- waiting for the same address, and only whoever can edit it gets it.

insert into public.features (key, name, status, sort_order) values
  ('custom_domain', 'Your own domain', 'live', 75);
-- On no plan, and with no price: switched on store by store until there is one.
insert into public.addons (id, name, description, sort_order) values
  ('custom-domain', 'Custom Domain', 'The store page on the store''s own web address.', 30);
insert into public.addon_features (addon, feature) values ('custom-domain', 'custom_domain');
select public.sync_tenant_entitlements(id) from public.tenants;

create table public.storefront_domains (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  hostname text not null check (
    hostname = lower(hostname) and char_length(hostname) <= 253
    and hostname ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.){2,}[a-z]{2,63}$'),
  -- pending: the record isn't there yet. issuing: it is, and Cloudflare is
  -- making the certificate. active: the store is open there.
  status text not null default 'pending' check (status in ('pending', 'issuing', 'active')),
  cloudflare_id text,
  -- What is in the way, in words the store can act on.
  problem text check (char_length(problem) <= 300),
  created_at timestamptz not null default now(),
  checked_at timestamptz,
  active_at timestamptz
);
create unique index storefront_domains_host_idx on public.storefront_domains (hostname) where status <> 'pending';

-- The address now points at this store. Anybody who had it before no longer
-- does. Returns the Cloudflare id the address already has, if any. The row is
-- locked, so two checks at once make one certificate.
create function public.claim_store_domain(p_tenant uuid, p_hostname text)
returns text
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id text;
begin
  perform pg_advisory_xact_lock(hashtextextended('domain:' || p_hostname, 0));
  delete from public.storefront_domains
   where hostname = p_hostname and tenant_id <> p_tenant and status <> 'pending'
  returning cloudflare_id into v_id;
  update public.storefront_domains
     set status = case when status = 'pending' then 'issuing' else status end,
         cloudflare_id = coalesce(cloudflare_id, v_id), checked_at = now()
   where tenant_id = p_tenant and hostname = p_hostname
  returning cloudflare_id into v_id;
  return v_id;
end;
$$;

-- Which store an address is, for a request that arrived on it. `on` is false
-- once the store no longer has the feature; the visitor is sent to /s/<slug>.
create function public.store_for_domain(p_hostname text)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object('slug', t.slug, 'on', public.tenant_has_feature(t.id, 'custom_domain'))
    from public.storefront_domains d join public.tenants t on t.id = d.tenant_id
   where d.hostname = lower(p_hostname) and d.status <> 'pending';
$$;

-- A store's address once it works, for links and for search engines.
create function public.store_domain(store_slug text)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select d.hostname
    from public.storefront_domains d join public.tenants t on t.id = d.tenant_id
   where t.slug = lower(store_slug) and d.status = 'active' and public.tenant_has_feature(t.id, 'custom_domain');
$$;

alter table public.storefront_domains enable row level security;
revoke all on public.storefront_domains from anon, authenticated;
grant select, insert, update, delete on public.storefront_domains to service_role;
revoke execute on function public.claim_store_domain(uuid, text), public.store_for_domain(text), public.store_domain(text)
  from public, anon, authenticated;
grant execute on function public.claim_store_domain(uuid, text), public.store_for_domain(text), public.store_domain(text)
  to service_role;

notify pgrst, 'reload schema';
