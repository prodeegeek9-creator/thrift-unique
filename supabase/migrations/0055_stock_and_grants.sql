-- Selling one of several, and tighter grants.
--
-- 1. orders.stock_taken: whether this order took one out of stock
--    (products.quantity_available). A paid order does; a second payment for an
--    item that had already gone doesn't. A refund that relists the item puts
--    one back only for an order that took one (worker/lib/refunds.js).
--    Null on orders from before this migration, and until an order is paid.
--    Written by the Worker only.
alter table public.orders add column if not exists stock_taken boolean;

-- 2. Write grants nothing uses. Supabase grants every privilege on a new table
--    to signed-in users; these never had them taken back. Row-level security
--    already refuses their inserts, updates and deletes (none has a write
--    policy), but TRUNCATE is not covered by RLS, and a later policy added for
--    another reason would have opened the rest. The Worker writes them under
--    the service key. SELECT is left as it was.
revoke insert, update, delete, truncate, references, trigger
  on public.platform_admins,
     public.operator_audit,
     public.nudge_events,
     public.carts,
     public.status_posts,
     public.refunds,
     public.seller_exception_rates
  from anon, authenticated;

-- 3. The one function without a fixed search_path (security advisor:
--    function_search_path_mutable).
alter function public.normalize_whatsapp_number() set search_path = public, pg_temp;
