-- Listings are saved by the Worker only.
--
-- Apply AFTER the Worker and dashboard that go with 0056 are live: until then
-- the dashboard still writes listings itself and this would stop it.
--
-- Any staff member could change or delete any column of a listing straight from
-- the browser. Saving now goes through /api/listings, which checks the fields
-- against the template; RLS reads are unchanged.
drop policy "team writes listings" on public.products;
revoke insert, update, delete on public.products from authenticated;
