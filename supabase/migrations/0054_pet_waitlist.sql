-- Pausing pet listings, and telling people when they are back.
--
-- A pet store pauses listings with a flag, no deploy needed:
--
--   insert into tenant_features (tenant_id, flag, enabled)
--   values ('<id>', 'pet_listings_paused', true)
--   on conflict (tenant_id, flag) do update set enabled = true;
--
-- While it is on, somebody who wants to list a pet (or is partway through)
-- is told listing isn't available right now and that they will be messaged
-- when it is back (routes/waha.js, petPaused). Their chat is kept here, and
-- an answer they had started is kept in bot_conversations as it was.
--
-- Turning the flag off (enabled = false) reopens listing, and the Worker's
-- minute sweep (routes/petWaitlist.js) messages everybody waiting, once,
-- from the store's own number. A row left in 'sending' by a crash is never
-- sent again, the safe way round for a message to somebody who has not just
-- written. Somebody already told who asks again in a later pause is put back
-- to 'pending', so each pause tells them once.
--
-- Platform data: nothing is granted to anon or a signed-in user.
create table if not exists public.pet_waitlist (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  -- The chat they wrote from (…@lid or …@c.us), where they are told.
  chat_id text not null,
  -- Their number as WhatsApp gives it, for the owner to see; may be unknown.
  phone text,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  error text,
  created_at timestamptz not null default now(),
  -- When the bot last said listing is paused, so a burst of photos gets one answer.
  told_at timestamptz,
  sent_at timestamptz,
  unique (tenant_id, chat_id)
);

create index if not exists pet_waitlist_pending on public.pet_waitlist (created_at) where status = 'pending';

alter table public.pet_waitlist enable row level security;
revoke all on public.pet_waitlist from anon, authenticated;
grant select, insert, update on public.pet_waitlist to service_role;
