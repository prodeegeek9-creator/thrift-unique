# Vendwyze — Multi-Tenant WhatsApp Commerce Platform

Many independent seller businesses, one backend, one feature-flagged codebase.
A seller runs their whole store through WhatsApp — listing conversationally to
a bot, auto-posting to their own social channels, taking payment through the
platform — and this dashboard is where they check on it.

This is a fresh build. The old single-store marketplace that used to live in
this repo (`index.html`, `sell.html`, `dashboard.html`, `chat.js` and the
admin-proxy `worker.js`) has been removed, and the database is a new, empty
Supabase project rather than the one that site ran on. Nothing is carried
over. The old code is in git history if it is ever wanted.

## "Vendwyze" and "Unique Thrift" are the same project

This repo was renamed mid-build (`43f3f6e`, "Rebrand the platform as
Vendwyze"). If a conversation, a doc, or a server refers to either name,
assume it means this codebase — not two products sharing infrastructure.
That confusion already cost one session a round of wrong assumptions, which
is why this note exists.

## Items brought to a store: the photo-review intake

Two Python services that are **not in this repo** run on their own server
(systemd units `vendwyze-photo-check` and `vendwyze-photo-review`, code in `/opt/vendwyze-photo-check`):

- **photo-check** (Flask, `POST /check`): downloads a photo from WAHA, runs
  plain-code checks — size, light, blur, near-duplicates — stores it in the
  private `listing-photos` bucket and inserts a `listing_photos` row,
  `'rejected'` with a reason or `'pending'`.
- **photo-review** (a polling worker): waits until a draft's photos have
  stopped arriving for 30 seconds, labels every pending photo's shot type in
  one vision-model call, marks each `'passed'` or `'rejected'`, and tells
  the seller on WhatsApp what was rejected and what is still missing.

Their tables were first created by hand on the live database;
`0038_photo_review.sql` brings them into the repo, closes the default grants
they were created with, and links a submission to its draft.

**This is now the canonical intake** for Growth and Business stores:
`photo_review` is a Growth flag like escrow (migration 0042), seeded with the
others and flipped by a plan change, and the platform can still switch it on
or off for one store by hand. Starter stores keep the old one
(`worker/lib/intake.js`, no photo checks, no AI) and see the Photo
requirements card locked with a Growth badge. A conversation
finishes in whichever flow it started in. The two are not parallel systems
any more — the new one *feeds* the old one's end:

```
SELL on the store's WhatsApp
  → lib/photoIntake.js: category, name, price, condition, flag questions
      (flaws? a phone?), seller's name, summary → YES
  → a listing_drafts row (extracted.source = 'sell')
  → each photo → photo-check /check → listing_photos
  → photo-review labels the shots; the 0038 triggers flip the draft to
    'ready' once every required shot has passed
  → routes/photoReview.js, every minute: photos copied to product-images,
    a submissions row filed (draft_id set), draft 'published'
  → the existing path, unchanged: review queue, approve/decline,
    consignor bank details, consignor payouts
```

The category comes first because each needs different shots
(`photo_shot_rules`); the details come before the photos so the photo stage
can end on its own — the item goes to the store the moment the last
required shot passes, with no "done" to type.

Configuration on the Worker: `PHOTO_CHECK_URL` (in `wrangler.jsonc` vars)
and `PHOTO_CHECK_KEY` (a secret, the same value as the service's
`PHOTO_CHECK_KEY`). Without both, every store gets the old intake whatever
its flag says. The URL must be a hostname with HTTPS — a Worker cannot call a
bare IP, and the key travels in a header.

**Each store sets its own expectations** (`0041_store_photo_requirements.sql`,
Dashboard → Settings → Photo requirements, owner only): which categories it
takes (`store_photo_categories`), and per shot Required / Optional / Off
(`store_shot_rules`). Both store only the *differences* from the platform
defaults in `photo_shot_rules` — setting a shot back to its default deletes
the row — so a store that never opens the card follows the defaults as they
change. The main shot can't be changed, and a shot that depends on a question
(flaws, a phone) can only be left on or switched off; a trigger enforces both.
`store_shot_rules_for()` gives a store's effective rules (the Worker uses it
to tell sellers what to send), `listing_draft_missing_shots()` reads the same
overrides, and changing a rule re-checks the store's drafts still waiting on
photos, so loosening one can make a waiting item ready at once. A store that
declines every category tells anyone who sends SELL it isn't taking items
over WhatsApp. Photo *quality* thresholds (size, light, blur) are still
platform-wide, in photo-check.

**What the AI costs** (`ai_usage`, migration 0042): the photo-review service
writes one row per OpenAI call — store, draft, model, photos, input / cached /
output tokens, and `cost_usd` worked out from `OPENAI_PRICE_INPUT_PER_M`,
`OPENAI_PRICE_CACHED_PER_M` and `OPENAI_PRICE_OUTPUT_PER_M` in its `.env`
(US dollars per million tokens; without them only the tokens are kept).
Platform data: no grant to anon or a signed-in user. Cost per item:

```sql
select d.extracted->>'title' as item, t.name as store, count(*) as ai_calls,
       sum(u.images) as photos, sum(u.cost_usd) as cost_usd
from ai_usage u
join tenants t on t.id = u.tenant_id
left join listing_drafts d on d.id = u.draft_id
group by u.draft_id, d.extracted->>'title', t.name
order by max(u.created_at) desc;
```

**Seeing it in the console** (migration 0048): `/admin/ai` lists every AI
call — store, item, photos, input/cached/output tokens, cost, the prompt's
text and the model's reply as it came back — with totals for today (Lagos),
7 and 30 days and all time (`ai_usage_totals()`). `/admin/bot` shows the
bot's WhatsApp chats from `bot_messages`, named where a seller gave a name,
with the review service's own messages (`source = 'photo_review'`) marked as
the AI's. Both are read through the Worker as an operator
(`worker/routes/adminLogs.js`); neither table is granted to anyone signed in.

**Photo size for the AI** (migration 0049): `OPENAI_IMAGE_DETAIL` in the
photo-review service's `.env` — `low` (one 512px view, far fewer tokens),
`high`, or `auto` (the default) — is recorded on each call as
`ai_usage.image_detail` and shown in the AI log with tokens per photo, so
the two can be compared on real items before choosing.

**What the AI reads from the item** (migration 0044): the same call that
names each photo's shot also describes the item — what it looks like,
whether it has a screen, whether it fits the category the seller picked, and
visible problems (dirty, stained, damaged, worn, missing parts). It is saved
on the draft (`listing_drafts.ai_item`) and, when the item is filed, becomes
`submissions.ai_issues` / `ai_note`: an "⚠️ AI noticed" line on the review
card and in the owner's WhatsApp alert. A note for the owner, never a reason
to refuse a photo. The seller gets a tip if it looks dirty. Its first read
also decides `has_screen`, which a gadget's "Screen on" shot now depends on:
the seller is asked for it "if it has a screen" (`AI_FLAGS` in
`lib/photoIntake.js`), never asked the question. `is_phone` works the same
way: "About phone (if it's a phone)", decided by the AI, not asked, so a remote or a charger can
finish. The AI may label a photo as any shot of the category; the database
alone decides what is still missing.

A category settles what it can (migration 0047): `default_condition` skips
the condition question and files the item with that one (Food and Handmade:
brand new), and `title_example` is the example in "What is the item called?",
so food isn't asked whether it's fairly used or shown a Zara blazer.

One photo can count for several shots (migration 0046): the AI names the
main one in `shot_type` and any others it clearly shows in
`listing_photos.also_shot_types` — a phone's front showing a cracked screen
covers both Front and Flaw close-up — and `listing_draft_missing_shots()`
counts either. When the photo-check service refuses a duplicate, the Worker
says what the earlier copy already counts for and what is still needed,
rather than just "already sent".

Only a clear screenshot (a phone's status bar, app buttons, a chat or web
page around the picture) is refused as not a photo of the item. A photo
that looks like it came from a shop or the internet is not refused — a
seller's own photo can look professional — but the AI marks the item
(`ai_item.shop_photo`) and the owner's review card says "Some photos may be
from a shop or the internet". A picture showing front and back side by
side counts for both (`also_shot_types`).

A reply about one photo (rejected, or failed to check) quotes it, from the
Worker and from the review service alike, so a seller who sends four at once
can see which one to retake. Only a real WhatsApp message id is quoted.

The blur check is a floor, not a judge: 25 (migrations 0043, 0045). A
Laplacian score can't tell a plain surface from a soft one — a sharp photo of
a phone's black, switched-off screen scored 43, a sharp remote on a plain
floor 92 against the original 100 — so the plain code only stops photos
blurred past recognition, and the review AI, which sees the photo, rejects
the rest as 'blurry' when they are.

The AI's main job is naming each photo's shot (front, label, flaws…); the
size, light, blur and duplicate checks are plain code. Doing without it
entirely means a *guided* photo stage instead — the bot asks for one shot at a
time ("now the size label") and takes the photo as that shot — which costs
nothing per item but can't tell when somebody sends the wrong thing.

Both services and the Worker talk to the same self-hosted WAHA (session
names like `ut-platform`, `ut-kay-stores` are this project's tenants).

## Pets listed on the store's own site

A store can take pets instead of items and list them on its **own** website
rather than on Vendwyze. PuppyPlace (puppyplace.ng) is the first. Somebody
messages the store's WhatsApp ("Hi PuppyPlace, I want to sell my dog", or
SELL), and `lib/petIntake.js` asks for the pet, breed, age, sale or adoption
and price, city, vaccinations and deworming, anything else buyers should know,
up to six photos, a name and the WhatsApp number buyers should use. On YES,
`forwardPetListing()` in `routes/waha.js` copies the photos into
`product-images` and POSTs the listing to the site, which holds it until the
store approves it there. Nothing is filed here: no submission, no product,
no payout. Buyers ("do you sell puppies?") are left to the store, as on any
store's own number.

**Questions partway through** are answered, then the question the seller was
on is asked again; a question is never kept as an answer ("When does my listing
get approved" is not an age). Answered: when a listing is approved (at the
summary: that YES sends it), whether the store buys pets itself, whether
listing is free, whether videos can go on (photos only, with how to screenshot
one), "I'll take the photos later" (the answers are kept for 48 hours while it
waits for photos; the seller is welcomed back), a breeder with many breeds
(one per listing), and what price to ask (the pets page to compare). A video or
a voice note sent instead of an answer is called out. After the listing has
gone, "when will it be approved?" from that chat is answered while the site
still has it waiting (`petPendingAnswer` in `routes/waha.js`); anything else
they say stays the owner's.

**Answers are checked**, first as they come: a web link or "Listen" is not a
breed, an age needs a number and weeks, months or years, an area is not a
link or a phone number; each is asked again on the spot. Then **at the
summary**, once, everything is looked at together. The same rules, plus a
price under ₦1,000 or over ₦20m, flag anything that slipped through. When
the rules cannot vouch for every answer (a breed they do not know, an age
written oddly, a price outside ₦5,000 to ₦5m, a long seller name), one short
text-only call to OpenAI (`lib/petDetails.js`, the photo check's model) looks
for answers that are not what was asked or that contradict each other. It
sends the answers and nothing else from the chat: about 400 tokens, logged in
`ai_usage` as `pet_details`. A listing the rules vouch for (most of them)
costs nothing. Each flagged answer, at most three, is asked about in turn
("the *price* you gave, "₦20,000", doesn't look right… or reply *OK* to keep
it"), in the bot's own words, never the AI's. Anything kept is listed for the
owner in the new-listing message. `PET_DETAILS_CHECK` (Worker variable):
`auto` (the default), `always` to ask the AI about every listing, or `off`.
No key, or an error, goes straight to the summary.

**A seller who stops at the photos** (where most stop) is reminded once, from
the store's number, 3 hours after their last message and only between 8am and
9pm Lagos time, with their answers kept so there is nothing to fill in again
(`routes/petReminders.js`, every fifth minute). Not while the owner is in the
chat, and never twice for one listing (`remindedAt` in the draft).

Answers are read the way sellers write them: "Am selling", a price inside a
sentence ("50k per puppy", "200k, we can negotiate", which adds "Price is
negotiable." to the notes), a price under ₦1,000 checked ("Did you mean
₦70,000?"), any answer naming two breeds asked down to one (a list, "X and Y", "X x Y", "X/Y", or a cross that names both, like "Eskimo husky mix"; one breed with "mix" after it is fine, so is "Black and white Husky"), "No, <breed>" to a
suggested breed.

It is on for a store when all three hold:

- the store's `tenant_features` row `pet_listings` is enabled — set by hand,
  no plan seeds it:
  `insert into tenant_features (tenant_id, flag, enabled) values ('<id>', 'pet_listings', true) on conflict (tenant_id, flag) do update set enabled = true;`
- `PET_LISTINGS_URL` is set (`wrangler.jsonc` vars, PuppyPlace's
  `/api/seller-listings`);
- `PET_LISTINGS_KEY` is a Worker secret, the same value as `SELLER_API_KEY`
  on the site.

Without any of them, SELL on that store is the usual item intake. The site's
side of the contract is `docs/seller-listings-api.md` in the puppyplace-ng
repo.

**Photos sent in a burst are all kept.** WhatsApp delivers a batch of photos as
separate webhooks that the Worker handles at the same moment, and each used to
read the conversation, add its photo and save it back, so the last to finish
overwrote the rest (nine sent, two listed). The pet intake now saves only if the
conversation is unchanged since it was read (`persistIfUnchanged`, on
`updated_at`); one that lost the race reads the new draft and works out its
answer again. If a conversation stays busy through twelve tries the webhook
answers 503, so WAHA retries it.

**Answers are checked for what they should be.** A breed answer that is a
sentence ("I have a purebred Eskimo puppy and I'm looking for a buyer") is not
taken as the breed: the breed is picked out of it from a list of common names
and said back (*Breed: American Eskimo*), or the seller is asked for just the
name. A price range ("250k to 300") gets "which should I show?" with the
seller's own amounts, not an example they might copy. A photo sent with a
caption in answer to "anything else?" keeps both. A photo WhatsApp reports
before WAHA has the file is asked for again (`messageMedia`, three tries,
`MEDIA_RETRY_MS` apart, 1.5 s by default), and if it never arrives the seller is
told to send it again. "Done" or "sorry, that's all" at the first question ends
the chat politely.

**The photos are looked at.** When the seller says *done*, the photos are saved
(WhatsApp's own links do not last, and the summary may wait for a YES) and
`lib/petVision.js` asks OpenAI (`gpt-6-luna` at low photo detail) about each:
is a real, live pet the subject, which kind, and is its face visible. Photos that do not show the
kind of pet being listed (a person, a screenshot, a cat in a dog listing) are
left out and the seller is told which; at least one photo must show the face,
and that one goes first, since buyers see it first. The summary then says
"✅ checked". It never stops a listing: with no key, or if the model refuses or
times out, the photos go through unchecked, and the owner alert says they were
not checked automatically, and why (the key is not set on the Worker, OpenAI's
own error such as `HTTP 401`, or the photos could not be read back), so they
are looked at before approving and the cause can be fixed. Set
`OPENAI_API_KEY` (the same key the photo-review service uses is fine) as a
Worker secret; `PET_VISION_MODEL` and `PET_VISION_DETAIL` (`low`, `high`,
`auto`) override the defaults, and the three `OPENAI_PRICE_*_PER_M` values put
a cost on each call. Every call is written to `ai_usage` with `purpose =
'pet_photos'`, so `/admin/ai` shows what it cost next to the item reviews.

**The photos are also asked what breed they look like.** The same call
returns, for each photo, the breed it looks most like (or "mixed", or nothing
when it cannot tell) and how sure it is. The guesses are combined, weighted by
confidence; low-confidence guesses alone are not used. It never overrules the
seller. When the breed given and the photos disagree ("Rottweiler" against
"Boerboel"), the owner's new-listing alert says so; when they agree it says
that too. A seller who answers the breed question with "I don't know" carries
on, and after the photos is offered the breed they show ("It looks like a
*German Shepherd* to me. Reply *YES*…"), or asked again with *mixed* as the
fallback. Names are compared through the same list of breeds and spellings as
the breed question ("Alsatian" fits "German Shepherd", "Turkish" fits "Turkish
Angora"). A breed family rather than a breed ("Turkish",
"Shepherd", "Terrier", "Mastiff", "Bulldog", "Poodle"…) is asked about after
the photos: "Which *Turkish* breed is it? 1 Turkish Van (what the photos look
like) 2 Turkish Angora 3 Not sure, keep *Turkish*", with the one the photos
match first.

**A guide to each breed is written once.** When the site answers a new listing
with `breed_guide: "missing"` (it has no guide for that breed yet),
`lib/breedGuide.js` asks the same model, with text only and no photos, for three
short parts: about the breed, its temperament and the home it suits. The breed
name is cut to letters, numbers and spaces before it is used, and a name that is
not a breed (the model says so) files nothing. The text is sent to the site's
`/api/breed-guides` as a **draft**; the owner is told on WhatsApp and approves or
edits it in the site's admin → Breed guides, and only then do buyers see it, on
every dog of that breed. A breed that already has a guide is never written
again. It costs a fraction of a cent, is logged in `ai_usage` with `purpose =
'breed_guide'`, and like the photo check it can only help: no key or an error
means no guide, and the next dog of that breed tries again.

**The seller's name** is asked once. It is checked by plain rules
(`parseSellerName` in `lib/petIntake.js`): a lead-in such as "my name is" is
taken off, and "my name", "none", "test", "done", "or", a question, a phone
number, a web address or a single letter is refused with an example of what to
send. The pet's name given instead ("Zoe is her name") is kept as the pet's
(`name` on the site, shown in the summary) and the seller's is asked for again;
"Raya is the pet name, my name is Remina" gives both. At the summary, "change
the seller name Kenny" or "my name is Kenny" changes it in one message. Once a listing has
reached the site the name is kept in `pet_sellers` (migration 0052), by chat, and
the next listing from that chat uses it without asking ("I'll list this under
*Ade*, as last time"). The summary shows it with "(as before)", and replying
*NAME* there asks for a different one.

**Seller accounts on the pet site.** Each listing carries `owner_phone`, the
number of the chat it came from as WhatsApp gives it. The site makes that the
seller's account and answers with a one-tap log-in link (`manage_url`), which
the "✅ Sent!" message passes on. The site sends sellers their log-in codes and
"your changes are approved" notices through the store's own number, by POSTing
to `/api/pet-store/send` with the same shared key (`routes/petStore.js`):
`{ phone, text }`, or `{ to: "owner", text }` for the owner. Only stores with
`pet_listings` on can be sent from, and a number gets at most 8 an hour (the
owner 60).

**People who messaged before the bot was on** can be invited. A row in
`pet_invites` (migration 0050: store, phone number) is picked up by the
every-minute sweep (`routes/petInvites.js`), which sends the bot's opening
message from the store's own number, once, and marks it sent. The message says
who it is and asks them to reply *SELL*, which starts the conversation on
whatever chat their reply arrives on. A number is never invited twice per
store; a refusal by WhatsApp is retried up to three times; a row left
`sending` by a crash is never sent again. Rows are added by the platform, e.g.
`insert into pet_invites (tenant_id, phone) values ('<id>', '2348031234567');`

**Listings can be paused.** With the `pet_listings_paused` flag on (migration
0054), anybody who tries to list a pet, or is partway through, is told listing
isn't available right now and that they will be messaged when it is back, with
the pets-for-sale link for buyers. Their chat goes on `pet_waitlist`; an answer
they had started is left as it was. They are told at most once every 30
minutes, so a burst of photos gets one reply. Photo reminders and invitations
wait too. Turning the flag off reopens listing, and the every-minute sweep
(`routes/petWaitlist.js`) messages everybody waiting, ten a minute, once each,
that listing is back and to reply *SELL*. No deploy is needed either way:

```sql
-- pause
insert into tenant_features (tenant_id, flag, enabled) values ('<id>', 'pet_listings_paused', true)
on conflict (tenant_id, flag) do update set enabled = true;
-- reopen, and alert everybody waiting
update tenant_features set enabled = false where tenant_id = '<id>' and flag = 'pet_listings_paused';
```

**The seller is told when it is live.** Each listing sent to the site is
remembered in `pet_listings` (migration 0051) with the chat it came from. Once
a minute (`routes/petListings.js`) the Worker asks the site
(`GET <PET_LISTINGS_URL>/status?slugs=…`, same shared key) which of the ones
still waiting are live, and each seller whose listing is gets, in the same chat,
their link, the store's social pages, and a push to share it on Status,
Instagram, Facebook and with friends and groups, then the link again on its own
in a message made to be forwarded. Before that message the pet is posted to the
store's Facebook page and Instagram: `PET_SOCIAL_URL` (`wrangler.jsonc` vars)
is n8n's "Puppyplace Social Posting — Approved Pets" webhook, sent
`{ "slug": "…" }`, which reads the pet from the site, posts it once and answers
with the posts' links. When the `PET_SOCIAL_KEY` secret is set, the call
carries it as `Authorization: Bearer …`; set it here before turning on Header
Auth on the n8n webhook, or posts stop in between. Those replace the Facebook and Instagram pages in the
message; the other pages (TikTok) come from the site's status answer
(`socials`). If n8n fails or is slow (60 s), the seller gets the pages alone.
The store can switch the posting off with the tick in Admin → Pets; the status
answer then says `social_posting: false` and nothing is sent to n8n. It asks rather than waiting to be told, so it does not matter how
the store approved the listing (a tick in the admin, the edit form, the
database) and nothing depends on the site reaching this Worker. A listing
deleted on the site is dropped; one nobody approved in 60 days is given up on;
a notice WhatsApp refuses is retried up to five times; a row left `notifying`
by a crash is never sent again.

**Calls are explained, not answered, for people the bot has dealt with.**
Somebody the bot knows who rings a pet store's WhatsApp gets a message that it
does not take calls on that number, to send a message instead (and that *SELL*
lists a pet), with the pets-for-sale link for buyers: at most once an hour for
each caller. "Knows" means a message from them the bot handled, a conversation
with the bot that got past idle, a pet or a name saved from a listing, or an
invitation sent to their number (`knownToBot` in `routes/waha.js`). The idle
conversation filed when the owner types in a chat (to keep the bot out of it)
does not count, or every friend the owner chats with would be told. **Anybody else is left alone**: a friend,
family, a supplier or a buyer who has never used the bot rings the owner's
phone as normal and gets nothing. The notice itself does not make somebody
known. WAHA sends calls as the `call.received` event, which new sessions are
set up to send; a pet store linked earlier is subscribed by `routes/petCalls.js`
on the first fifth minute it is seen without it (WAHA restarts that session for
a few seconds, once). Only stores with `pet_listings` on are involved; any other
store keeps its calls. A call from somebody **in the middle of a conversation
with the bot** (a live pet conversation, not finished, not left for hours, not
one the owner has stepped into) is also declined (`POST /api/rejectCall`), every
time. The chat and the call may name the same person differently (a number and
a hidden WhatsApp id), so when they do not match, the numbers behind them are
compared. If WhatsApp will not decline, the message still goes.

## Structure

```
src/
  components/
    layout/      Sidebar, TopBar, BottomTabBar, SellerShell, TenantSwitcher,
                 navItems.js — the nav as data, each item carrying its flag
    ui/          Icon, TierBadge, StatusPill, BrandMark, PageHeader, LogoLoader
    Require*.jsx Auth, Feature, StaffRole — the route guards
    WhatsappLink.jsx  the QR-code pairing panel on Channels (and linking by phone-number code, POST /api/waha/session/code)
  pages/
    seller/      Overview, Listings, Orders, OrderDetail, Payouts, Contacts,
                 Disputes, Analytics, Team, Channels, Billing, Settings, Help
    public/      Product, ConfirmReceipt — the only two public documents
    FeatureUpsell.jsx  what a locked route renders instead of redirecting
    Login, Onboarding, ConnectChannels, NotFound
  lib/           supabase.js, AuthContext, TenantContext, ToastContext,
                 features.js, money.js, privacy.js, whatsapp.js, images.js
                 products.js, orders.js, payouts.js, contacts.js, disputes.js,
                 analytics.js, staff.js, channels.js, billing.js, waha.js,
                 dashboard.js, tenants.js, queryKeys.js — the data layer
  index.css      Tailwind + the design tokens
  App.jsx        Routes
  main.jsx       React root + providers
    admin/       AdminRoutes (lazy), Overview, Tenants, TenantDetail,
                 Escrow, Disputes, Audit — the platform console
worker/          Cloudflare Worker — the one origin that holds secrets
  lib/           env, supabase (service key), money, sign, paystack, orders,
                 operator — the cross-tenant privilege boundary,
                 member — tenant membership for the few calls RLS cannot check,
                 bot — the listing conversation, a pure function,
                 waha — every WAHA URL and payload, in one file,
                 media — WhatsApp photo → Supabase Storage
  routes/        paystack webhook, confirm, escrow sweep, storefront OG, admin,
                 waha — the inbound webhook and session linking
  test/          `npm test` — node:test, no network, no wrangler
supabase/
  migrations/    The schema, from nothing, in order
```

## Run it

```
npm install
npm run dev
```

`.env.production` already carries the Supabase URL and publishable key, so a
clone builds with no setup. Both are public by construction — Vite inlines them
into the bundle, so anyone who opens the dashboard has them already, and RLS is
what protects the data behind the key rather than its secrecy. Put a `.env` next
to it to point at a different project locally; it is gitignored.

The service-role key is not in either file and never will be. It belongs on the
Worker, via `wrangler secret put`, where the browser cannot reach it.

## Deploying

Cloudflare Workers Builds, from `main`. Every pull request runs the
tests and the build first (`.github/workflows/ci.yml`); nothing deploys from
there. `wrangler.jsonc` carries the build
command, because the old setup served the repo root and needed no build at all
while this one serves `dist/`.

Two things there are easy to get wrong, and both are commented in the file:

- **The Worker's `name` must stay `thrift-unique`.** Changing it does not
  rename anything — it points the deploy at a different Worker, which is how a
  green build ends up serving nothing at the URL people actually use.
- **`VITE_*` variables are read at build time**, so they belong in the
  Cloudflare project's *build* environment variables, not in Worker secrets,
  which are only readable at request time. Setting them there overrides
  `.env.production`, which is how a branch would point at a different Supabase
  project.

A build missing either variable fails outright rather than producing a bundle
that points every request at `undefined` — that failure mode ships a dashboard
which loads, looks perfectly normal and never shows a row.

## Public pages

The spec sells this as running a store *"without needing to build or maintain a
website"*, and there is still no cross-seller marketplace: a platform catalogue
would compete with the stores paying for reach. What there is, all served by
the Worker from the same bundle:

- **`/`**: the platform's own homepage: what it does, the plans, and "Open
  your store on WhatsApp" to the platform number. Indexable, with a link
  preview (`run_worker_first` in `wrangler.jsonc` routes it through the Worker).
- **`/s/:slug`**: each store's own page: its listings only, with search,
  categories and filters, its colour, logo and cover, where it is and where it
  delivers, its WhatsApp, and "Sell with us" for thrift stores whose number is
  linked. See "Store pages" below.
- **`/p/:code`**: one item, reached by a link somebody was sent. Instagram will
  not make a caption clickable; a forwarded link has to render as a photo and a
  price rather than bare text. "Buy now" opens checkout; "More from this store"
  links back to `/s/:slug`.
- **`/pay/:token`**: a payment link a store sent a buyer, for one item at a
  price agreed in chat. The price is inside the signed token.
- **`/order/:reference`**: where Paystack returns a buyer after paying.
- **`/confirm/:token`**: how escrow actually releases. Doing it purely in-bot
  is fragile exactly where it matters: sessions drop, the message scrolls away,
  and somebody is releasing tens of thousands of naira by typing a word with no
  record either side can point at later.

## The design system

Every colour resolves to a CSS variable. `tailwind.config.js` maps tokens to
`var(--c-*)`, `src/index.css` supplies the values, and **no component carries a
hex literal**. That indirection is not decoration: tenant branding re-points
these at runtime, and a literal is a colour that will not follow.

Colours are space-separated channel triplets (`18 48 30`) rather than hex, so
Tailwind's slash-opacity syntax keeps working — `bg-green/10` compiles because
the value is spliced into `rgb()` with `<alpha-value>` in the alpha slot. The
two tokens carrying their own alpha (`line`, `overlay`) are whole colours
instead, since an alpha already baked in cannot also be varied.

Two pairs look similar and must not be confused:

- `--c-gold` is the active nav pill. `--c-amber` is the "processing" status.
- Tier badges have their own tokens. A "Growth+" pill beside a locked nav item
  must not read as a success state.

Fraunces is the wordmark and headings, Inter is everything else.

**There is no dark theme.** Every mockup is light, and a dark palette nobody
designed would be a guess shipped as a feature. Adding one later is a second
block in `index.css`, a context to flip an attribute on `<html>`, and no
component touched — which is exactly what the indirection buys.

## Status is three colours

Green for settled, amber for in flight, red for wrong. `StatusPill.jsx` is the
only component that chooses between them, and a screen that invents a fourth
has invented a state nobody designed. The keys are the database enums, so a
status renders straight from a row:

| | |
|---|---|
| Orders | `awaiting_payment` → `processing` → `escrow` → `paid` → `completed` |
| Escrow | `none` · `held` · `released` · `refunded` |
| Listings | `draft` · `active` · `sold` · `archived` |
| Offers | `pending` · `accepted` · `declined` · `countered` · `expired` |
| Disputes | `open` → `under_review` → `resolved` |
| Publishing | `queued` · `posted` · `failed` · `skipped` |
| Staff roles | `owner` · `manager` · `staff` |

`escrow_status = 'none'` is a real state, not a null: Starter takes no hold at
all.

## The data layer

One module per domain under `src/lib/`, and **no `supabase.from()` in a page**.
A screen asks `fetchOrders(tenantId, { filter })`; it does not know what a
column is called.

| | |
|---|---|
| `products.js` | listings, counts, per-channel publish state |
| `orders.js` | orders, order detail, and the escrow timeline |
| `payouts.js` | available balance, pending escrow, payout history |
| `contacts.js` | buyers, via the `buyer_summary` view |
| `disputes.js` | raise and list |
| `analytics.js` | sales trend and channel attribution |
| `staff.js` | the three roles |
| `channels.js` | connection state via `channel_status()` |
| `billing.js` | usage counters, plan feature columns |
| `dashboard.js` | Overview tiles, recent orders, the upgrade nudge |
| `tenants.js` | store settings, share links, tenant branding |
| `queryKeys.js` | every TanStack Query key, tenant-scoped |

Three rules hold across all of them.

**Every query filters `tenant_id` explicitly**, and that is required for
correctness, not just defence. RLS returns rows for *every* tenant the signed-in
person belongs to, so a seller running two stores would otherwise see both
catalogues merged into one grid. The policy decides what they may see; the
filter decides which store they are looking at.

**Never `select('*')`.** Each module names its columns, and the list for a grid
is not the list for an editor — descriptions are the longest column on
`products` and no card displays one. The Worker too, though it reads under the
service key: its lists are in `worker/lib/columns.js`, so a column added later
(a token, an internal note) is read only once someone adds it there, and
`worker/test/rules.test.mjs` fails on any `select=*`.

**Totals are computed from rows, never stored.** A balance kept on the tenant
drifts the first time something is deleted or a webhook is replayed, and the
only person who notices is a seller disputing a payout.

Query keys are tenant-scoped from the first segment, so switching stores in the
sidebar cannot show the previous store's listings for a frame — the cache
simply has no entry to show.

## Charts

Series colours are a **separate ramp from the status colours**, defined as
`--c-series-*` in `index.css`. Green, amber and red already mean settled / in
flight / wrong everywhere else in the product, so a channel that happened to be
"series 4" wearing red would read as a failure.

The ramp was validated rather than chosen: worst adjacent pair is
Facebook↔Instagram at ΔE 13.0 under deuteranopia (target ≥8) and 16.3 for
normal vision (floor ≥15), with all five clearing 3:1 contrast on the cream
surface. **Re-run the check before changing any of them** — the first two
palettes tried looked fine and failed.

Channel attribution is a **stacked bar, not the donut in the mockups**. A donut
asks the reader to compare arc lengths around a circle, which is the comparison
people are worst at, and Instagram at 30% against Facebook at 19% is close
enough to be a coin flip. One straight axis, numbers written out beside every
channel, and the legend doubles as the table so identity never rests on colour
alone.

## Tenancy is three layers, and two of them are not in this bundle

`TenantContext` resolves which business you are acting as, once, from
`tenant_members` — **never from a URL parameter**. A tenant id the client
chooses is not tenancy, it is a request, and a request is what an attacker also
gets to make.

1. `src/lib/TenantContext.jsx` picks which of *your own* memberships is in
   front of you. This is presentation.
2. Postgres decides independently: `current_tenant_ids()` in every RLS policy.
3. The Worker decides a third time, in `worker/`, for the writes that run under
   the service key — where Postgres has stopped checking.

Only the second and third are security. The first is editable by whoever is
holding the laptop.

`current_tenant_ids()` is `SECURITY DEFINER` and that is load-bearing: the
policy on `tenant_members` calls it, and it selects from `tenant_members`.
Under the caller's own rights that is infinite recursion, reported as a policy
error a long way from its cause.

Role boundaries follow the Team screen. Staff can read and write listings and
nothing else — not the customer list, not orders, not payouts. Buyers, orders,
offers and payouts stop at manager.

## Feature flags, and why locked things stay visible

Which plan includes what is data: `plans` and `plan_features`, edited in the
console under Plans. `tenant_features` is what a store actually has, and it
decides whether a nav item renders locked, whether a route shows its page or an
upsell, and, in the Worker, whether the server will do the thing. **Only the
last is security.** Never let the UI promise a capability the Worker has not
been taught to grant.

Each `tenant_features` row says where it came from: `plan`, `addon` or
`override`. Changing a store's plan, or a plan's features, rewrites the first
kind through a trigger. An override is a decision somebody made in the console
for that one store. It survives a plan change until it is handed back.

`RequireFeature` **does not redirect.** This is the one real departure from the
guards it is modelled on. A locked feature is something the seller could buy,
so the route resolves, the URL stays, and the page explains what the tier
unlocks. Hiding locked items would remove the only place most Starter sellers
will ever learn the higher tiers exist. The copy in `FeatureUpsell.jsx` is
worth arguing about — it is the entire pitch, and "Upgrade to unlock" is not a
pitch.

### Store pages

Migration `0065`. `public_storefront()` gives the page's words and delivery
areas, `public_catalogue()` a page of items for a search. Both answer for one
live store, and only the Worker may call them (`worker/routes/storefront.js`).

- **Speed.** The first 24 items are written into the page by the Worker, so a
  phone draws them without a second trip. The dashboard is a separate download
  (`src/pages/seller/index.js`) that a buyer never makes.
- **Filters live in the address** (`shared/catalogue.js`), so a filtered page
  can be shared. They come from the store's own items: conditions, prices, and
  the choices in its listing templates. A field hidden from buyers is neither
  searched nor filtered on.
- **Categories** are free text on the listing. The WhatsApp assistant fills
  them in, and prefers ones the store already uses. An item with none falls
  under its template's name when the template has fields (Cars, Pets).
- **Delivery fees are information.** Checkout still charges for the item only.
- The dashboard's **Store page** screen edits all of it
  (`worker/routes/storeSettings.js`), and the setup list on the overview points
  to what is missing.

**Visits** are counted in `store_views` (migration `0067`), one row per visitor,
page and day. The visitor is a keyed hash that changes daily; no address or
device is kept. Robots and the store's own team are left out. WhatsApp taps are
counted the same way.

### A store's own domain

Migration `0066`: `www.adasthrift.com` instead of `/s/adas-thrift`, through
Cloudflare for SaaS (`worker/lib/domains.js`). It is the add-on "Custom Domain",
on no plan and with no price, switched on per store in the console. The store
adds one record, a CNAME from its address to `<slug>.stores.vendwyze.com`. That
name is different for every store, so the record also proves who owns it. Nothing
is asked of Cloudflare until it is there. The hourly cron keeps checking.

Off until this is done once:

1. Put `vendwyze.com` on Cloudflare, in the account the Worker is in.
2. In that zone, SSL/TLS → Custom Hostnames: enable Cloudflare for SaaS, and
   set the fallback origin to `fallback.vendwyze.com`, a proxied `AAAA` record to
   `100::`.
3. Add a proxied `CNAME` record `*.stores` → `fallback.vendwyze.com`.
4. Add a Workers route `*/*` to `thrift-unique`. Any other name on the zone that
   isn't the Worker's (a mail or n8n server behind the orange cloud) needs a
   route of its own set to "None", or it would be answered by the Worker.
5. Set `CLOUDFLARE_ZONE_ID` and `CUSTOM_DOMAIN_TARGET` in `wrangler.jsonc`, and
   `wrangler secret put CLOUDFLARE_API_TOKEN` with a token that has only "SSL
   and Certificates: Edit" on that zone.

A bare domain (`adasthrift.com`) can't carry a CNAME everywhere, so `www.` is
put in front of one. The store can forward the bare name where it bought it.

## Plans, limits, templates and jobs

Migration `0056` holds the core the other features sit on. None of it needs a
deploy to change.

- **Plans and add-ons** are rows, edited in the console. Connect and Storefront
  exist, off sale and with no price. `shared/planCatalog.js` is only the
  fallback for when the database can't be read.
- **Limits** hang off a plan, an add-on or one store. No row means no limit,
  and no plan is seeded with one. Listings and team members are refused by
  triggers, so no route can go round them. Putting a sold item back is never
  refused. AI meters have a `consume_usage()` function but nothing calls it yet,
  and the console says "not counted yet" beside them.
- **Templates** (General item, Pets, Cars, Real estate) are lists of fields.
  Saving one writes a new version, and a listing keeps the version it was made
  with. Fields are JSON in the version, checked by `shared/templates.js` in the
  browser and the Worker. A field hidden from buyers never leaves through
  `public_product`.
- **Jobs** are rows in `jobs`, run straight after the request and retried by the
  minute cron. A listing added in the dashboard is posted to Status this way.
  Failures show in the console under Jobs.
- **The activity page** reads `store_audit_log`, which triggers write.

Two migrations, either side of a deploy:

1. Apply `0056` **before** the Worker that uses it. The old Worker runs on it.
2. Apply `0057` **after** that deploy. It stops browsers writing to `products`
   directly, which the old dashboard still does.

The Terms, Refunds and About pages and the refund note on the homepage name
Starter, Growth and Business in prose. Moving buyer protection between plans in
the console makes them wrong, so change them with it.

## Money is in naira

Paystack speaks kobo, this application speaks naira, and the conversion happens
exactly once — at the webhook, in the Worker. **Nothing in `src/` divides by
100.** A number that looks a hundred times too big is a bug upstream, and
dividing it here would hide it.

Commission is stored per tenant rather than per tier, because the Business tier
is explicitly negotiable and a tier-derived rate has nowhere to record that.

## Buyers belong to their seller

`buyers` is scoped per tenant, so the same person buying from two sellers is
two rows. Each seller owns their own customer relationship — that is what they
are paying for, and a shared buyer table would quietly make the platform the
one with the customer list.

Phone numbers are masked wherever they are displayed — `+234 80••••21`, on
Overview, Orders, the order detail and Contacts, via `maskPhone()` in
`src/lib/privacy.js`. That is presentation, not protection; what actually keeps
staff out of the customer list is the role check in the RLS policy.

## Channel attribution lands before anything reads it

`orders.source_channel` is written from the first order, though nothing reads
it until Analytics in phase 6. It is a Business-tier read fed by a
Starter-tier write: ship orders without it and the first Business customer gets
an empty chart with no way to backfill, because the information never existed.

## Listing is WhatsApp-first

"Open WhatsApp" is the primary green button; "Add manually" is the secondary
outline below it. The conversational flow is the product and the web form is
the fallback for a seller already at a desk — `listingDeepLink()` in
`src/lib/whatsapp.js`.

The deep link tags the store slug so a seller with two shops lands in the right
one, but that tag is a **hint**: the Worker resolves the real tenant from the
sender's number against `tenants.whatsapp_number`, and a tag that disagrees
loses.

### Two kinds of WhatsApp session

This is the thing to hold on to when reading `worker/routes/waha.js`, because
almost every decision in that file follows from it:

| | |
|---|---|
| **the platform session** | One number, every seller. What the "Open WhatsApp" button deep-links to, and where the listing conversation happens. An inbound message is resolved to a store by the sender's number. |
| **a tenant session** | The seller's own WhatsApp, linked by scanning a QR code, or by typing a code from the owner's phone number (Link with phone number instead). It exists to post to their **Status** — which is the Starter tier's entire distribution channel, and is impossible from a platform number, because Status goes to *their* contacts. |

Inbound traffic on a tenant session is deliberately ignored. That session is
the seller's real WhatsApp with their real customers in it, and a bot answering
their buyers on their behalf is not something to switch on by accident.

### The conversation is a pure function

`worker/lib/bot.js` has no `fetch`, no database and no clock beyond what is
handed in. `step(conversation, message, ctx)` takes the conversation as it was
stored and returns the conversation as it should now be stored, what to say,
and at most one thing to do. The route does the I/O.

That is most of why the flow is worth writing this way: every branch a seller
can take is reachable in a test without a WhatsApp account, a WAHA server or a
network. Only four HTTP calls in `worker/lib/waha.js` need a real server.

Two details that are not arbitrary:

- **`35k` parses.** Nigerian sellers write prices that way constantly, and a bot
  that answers "I didn't understand that price" to `35k` reads as broken on the
  first try.
- **Photos end on the first thing that is not a photo.** A seller who sends
  three angles and then types "brown leather jacket" is two answers from done
  rather than five, and `done`/`ok`/`next` are filtered so they cannot become
  an item's name.

### Listings by AI

A store with the `ai_listing` feature (on no plan to begin with: switch it on
for one store in the console, or tick it on a plan) can send photos, a voice
note, a video or plain words, all at once, and gets one listing back to
approve. Nothing is posted until the seller answers YES.

- **Messages are answered together.** Each goes into `bot_inbox`, and its
  webhook waits for the chat to go quiet. `claim_bot_turn()` gives the lot to
  one caller. If that one dies, the minute cron takes over.
- **`lib/aiListing.js`** is pure: what to ask the AI, what to make of the
  answer, and every line the seller reads. The AI fills in a form
  (`lib/ai.js`, strict JSON); none of its own words are sent as conversation.
  A price, condition or stock only counts if the seller said something.
- **`routes/aiBot.js`** fetches, transcribes, saves and sends.
- **Changing what is listed** ("I sold the red gown", "make the bag 30k") always
  asks YES or NO first, and is saved against the stock the seller was shown.
- **When the AI can't**, for whatever reason, the question-by-question flow
  above takes over. Without `OPENAI_API_KEY` nobody has AI listings.
- Each listing started counts once against `ai_listings`. Commands and
  questions don't.

There is no auto-publish. `AI_MODEL`, `AI_TRANSCRIBE_MODEL` and
`AI_IMAGE_DETAIL` change the models; change the `OPENAI_PRICE_*` values with them.

### Looking after the numbers

WAHA is not an official client, so a number can be banned.

- **Pace.** Every send waits its turn for that number (`sendSlot()`, backed by
  `whatsapp_send_slot()`). Messages to people who never wrote first wait
  longer and have a daily cap (Console, WhatsApp).
- **Spares.** Vendwyze's own numbers are rows in `platform_numbers`, added,
  linked by QR and switched in the console, with no deploy. `WAHA_SESSION` and
  `VITE_WHATSAPP_NUMBER` are only the fallback. A message to a spare is
  answered from that spare.
- **Alerts.** `routes/healthCheck.js` asks every five minutes. Anything down
  for ten minutes is told once: a store's number to its owner; ours, the WAHA
  server or the AI to the console, the alert phone (from another number that
  works) and `ALERT_WEBHOOK_URL`, a Worker secret that gets `{ title, text }`.

### Stock, options and low-stock alerts

Migration 0059. `products.quantity_available` is what is left. A listing that
comes in sizes or colours has a row for each in `product_variants`, and its
quantity is their total. An option's number never changes and is never reused,
so `GOWN22-2` in a chat always means the same one.

Nothing writes a quantity directly. An edit goes through `save_listing()`, an
order through `take_stock()` and a refund through `return_stock()` (both safe to
repeat), and everything else through `adjust_stock()`. Triggers write a line in
`inventory_movements` for every change, which the editor shows as "Stock
history". A sale on a connected website should call `adjust_stock()` with reason
`sale`, source `website` and its own `p_ref`, so that a repeat does nothing;
`products.variants_changed_at` moves whenever an option does.

Owners change stock in words on WhatsApp: "mark the iPhone 15 Pro as sold",
"change the price of GOWN22 to 30k", "restock GOWN22-2 5", "how many gowns are
left?". `worker/lib/stockWords.js` reads these without AI, for every store; what
it can't read goes to the AI where the store has it. Either way nothing changes
until they answer YES.

Only sales raise an alert, and only for something there was more than one of.
The database records it and queues a `stock.alert` job a minute later, so a
cart of five is one message. The level is 2 unless Settings or the listing says
otherwise.

### Importing a file

`/dashboard/listings/import` reads a CSV in the browser and matches its
columns. `shared/importRows.js` reads a row for both the preview and the Worker,
and the `import.run` job makes the listings a few at a time. Complete rows go
live; the rest become drafts that say what is missing.

### Replays

WAHA retries a webhook it believes failed, and a retried "yes" that creates a
second product is the kind of bug a seller notices and cannot explain. Every
inbound message is written to `bot_messages` with a unique `external_id` first;
an insert that collides ends the request. Engines that send no message id fall
back to sender + WhatsApp's own send timestamp, which a retry carries unchanged.

After that row is written the handler answers `200` to everything — a later
failure is logged, not turned into a status code that asks for the whole
conversation again.

## Adding a colleague

The Team screen could list staff and never add one. The button was disabled
with a tooltip pointing at the README, which is how it was reported: *"I can't
add users. It says it needs a worker."*

It genuinely did. A membership row needs a `user_id`, and turning
`ada@example.com` into one means reading `auth.users` — not in the exposed
schema, and it should stay that way, because it holds the password hash and
every recovery token. So the Worker resolves the address through
`user_id_for_email()`, a function only `service_role` may execute, and writes
the row itself.

**No email is sent, on purpose.** `generate_link` creates the account and hands
back a link without delivering it, which suits a platform whose whole premise
is that people talk on WhatsApp — the owner gets a link and a *Send on
WhatsApp* button. It also means invitations do not quietly stop working when a
project's SMTP is unconfigured or its hourly mail allowance runs out, which
shows up as "I invited them last week and they never got it".

Two outcomes, and the seller is told which:

| | |
|---|---|
| **they already have an account** | Added straight away, `accepted_at` set. No link — they have a password and can sign in. |
| **they do not** | An account is created, `accepted_at` stays null, and the owner gets a link to pass on. The row shows as **Invite not accepted** until they use it. |

Owner only, and the server checks the plan rather than trusting that the UI
hid the screen. A manager who could add staff could add an *owner*, which is
the same thing as promoting themselves.

## The notification bell

It was a `<button>` with no `onClick` and an amber dot that was always lit —
worse than having no bell at all, because a permanent unread badge teaches
people to stop looking at the one place the app has to interrupt them.

There is no notifications table, deliberately. Everything worth interrupting a
seller about is already a row they own: an order nobody has posted, a dispute
waiting on them, money they can withdraw, a WhatsApp session that has died.
Deriving the list means it cannot go stale, cannot be missed because a write
failed, and needs no backfill for stores that existed before the bell worked.

Two rules it follows:

- **Ordered by what it costs to ignore**, not by recency. A dispute left alone
  becomes a refund.
- **The dot only counts bad news.** Money waiting to be withdrawn is good news,
  and good news that nags is noise.

## The database

Project `vhmyzawgtstjtavwzpzn`, built from nothing, in order:

| | |
|---|---|
| `0001_tenancy.sql` | tenants, members, feature flags, scope helpers, RLS |
| `0002_catalog_and_orders.sql` | products, buyers, orders, offers, the Contacts view, `public_product()` |
| `0003_channels_payouts_disputes.sql` | publishing, OAuth connections, payouts, disputes |
| `0004_function_grants.sql` | revoke the default PUBLIC `EXECUTE` on every function |
| `0005_revoke_anon_execute.sql` | and the *explicit* `anon` grant, which 0004 missed |
| `0006_table_grants.sql` | table privileges cut back to match the policies |
| `0007_public_code_default.sql` | `products.public_code` generates itself |
| `0008_public_code_default_grant.sql` | and the grant 0007 revoked, which broke every insert |
| `0009_platform_operators.sql` | `platform_admins`, the append-only `operator_audit` |
| `0010_whatsapp_sessions.sql` | `bot_conversations`, `bot_messages`, session status |
| `0011_product_images.sql` | the `product-images` storage bucket |
| `0012_whatsapp_secret.sql` | the webhook secret moved off `tenants` |
| `0013_revoke_bot_tables.sql` | the default grants those three tables came with |
| `0014_staff_invitations.sql` | names on memberships, and `user_id_for_email()` |
| `0015_signups.sql` | `signups`: a seller opening a store over WhatsApp, until approval |
| `0016_normalize_whatsapp_number.sql` | a store's number stored as `234…` digits, whoever writes it |

`supabase/seed/` holds two files that are **not** migrations and do not run on
every database: `first_tenant.sql` creates the one account the bot cannot
(chicken and egg — see the file), and `sample_catalog.sql` fills a store with a
demo catalogue so the dashboard looks like the design rather than like a set of
empty states. Both target one tenant by slug and are safe to run twice.

The sample pictures are app assets — `public/samples/*.jpg`, referenced with a
leading slash. `imageUrl()` in the bundle and `publicUrl()` in the Worker tell
an asset from a storage object by that slash, because a real uploaded object's
path always begins with the tenant id. So the demo needs no upload and no
credentials: the pictures deploy with the code. They are drawn rather than
photographed, and rasterised to JPEG rather than left as SVG, because a link
preview scraper and WhatsApp Status both want a raster image.

Seven of those thirteen exist because of a trap worth knowing about. A new function
in `public` ends up with **two** separate `EXECUTE` grants: the `PUBLIC` one
Postgres adds, and an explicit one Supabase's default privileges give `anon`.
`revoke ... from public` removes only the first. So 0004 looked right, passed a
local test, and changed nothing that mattered — `seed_tenant_features()` stayed
callable without signing in, and it is `SECURITY DEFINER`, it writes, and it
takes the plan tier as an argument.

The local test passed precisely *because* it was local: a stub database with
hand-made `anon` and `authenticated` roles has only the PUBLIC grant. The
explicit ones exist only on a real project. Supabase's database linter is what
caught it — run `get_advisors` after every schema change, not just at the end.

0006 then cut the table grants back to match the policies, because Supabase's
defaults hand `anon` SELECT **and INSERT** on every table and leave RLS as the
only thing in the way. Two layers instead of one: a grant that does not exist
cannot be reached by a policy mistake.

0007 and 0008 are the same trap wearing a different hat. Revoking `EXECUTE` on
`gen_public_code()` broke **every product insert**, because a column default is
evaluated as the *inserting* role — so if a function is named in a policy, a
column default, a generated column or a trigger's `WHEN` clause, the role
touching that table needs `EXECUTE` on it.

0012 is the third variant, found while wiring the Channels screen. The webhook
secret added by 0010 went on `public.tenants` — where the table-level SELECT
grant from 0006 covers *every column, present and future*. No policy allowed
it; the grant did, and adding a column to a granted table publishes that column.
A column-level `REVOKE` would not have helped: with a table-level grant in
place, revoking one column from it does nothing. The secret moved to
`whatsapp_secrets`, following the pattern `channel_connections` already set —
a table whose every column is a credential gets RLS on, **no policy and no
grant**. 0013 then took the default `authenticated` grants off all three new
WhatsApp tables for the same reason.

The rule, stated plainly, since it has now surfaced four separate times:
**adding a table to `public` grants it to `authenticated` unless you say
otherwise, and adding a column to a granted table publishes that column.**

### Advisor findings that are meant to be there

`get_advisors` is worth running after every schema change, but four of its
current findings are the intended design and should not be "fixed":

- **`rls_enabled_no_policy`** on `bot_conversations`, `bot_messages`,
  `whatsapp_secrets`, `channel_connections`, `platform_admins`,
  `operator_audit`, `payment_problems`, `reconciliation_runs` and
  `web_signup_codes`, among
  others the Worker alone uses. That is the pattern, not an oversight — RLS on, no policy, no grant,
  reachable only under the service key.
- **`public_product()` executable by `anon`.** It is the storefront's one
  public read and returns a fixed, safe column list by design.
- **`current_tenant_ids()` / `has_tenant_role()` / `channel_status()`
  executable by `authenticated`.** Every policy in the schema calls the first
  two, so the signed-in role has to be able to execute them; all three are
  `SECURITY DEFINER` with a pinned `search_path` and scope themselves to
  `auth.uid()`.
- **`rls_auto_enable()` executable by `anon`.** Not ours — it is Supabase's
  own event trigger, the thing that turns RLS on for every new table in
  `public`. It returns `event_trigger`, so PostgREST cannot expose it and
  Postgres will not let it be called outside a DDL event. Left alone
  deliberately: it is platform-managed, and all it ever does is enable RLS.

`user_id_for_email()` is the one `SECURITY DEFINER` function that should
*never* appear in those lists. If it ever does, something has re-granted it and
the invitation route has become an email-enumeration endpoint.

### The first tenant

A tenant is provisioned by the Worker after the bot collects a business name
and a tier, and there is deliberately no self-serve tenant creation from the
browser — so with no Worker yet, the first one goes in by hand.
`supabase/seed/first_tenant.sql` does it: the owner's auth user, the store, the
membership and the flags in one pass. It is not a migration and does not live
in `migrations/`, because it is one person's account with one password and
should run exactly once.

### Every later tenant: over WhatsApp, approved by the operator

1. A number with no store messages the platform bot. It is asked for a business
   name, then an email (`signupStep()` in `worker/lib/bot.js`).
2. The Worker creates the store as `onboarding` on Starter, registered to the
   sender's number, so the seller never types their number anywhere
   (`provisionStore()` in `worker/lib/provision.js`). The email waits in
   `signups`, and no login exists yet. Until approval the seller can list, but
   nothing is public: each listing is saved, the store and product pages answer
   "not found", nothing is posted to Status and nothing can be bought. It all
   goes live on approval.
3. The operator opens the store in `/admin` and presses **Approve**
   (`approveStore()`). A new email gets an account and a set-password link, sent
   to the seller on WhatsApp. An email that already has an account is linked and
   told to sign in; a login link for an existing account never goes to whoever
   typed its address. If WhatsApp can't deliver, the console shows the link to
   pass on instead. **Turn down** suspends the store and creates nobody.

An invite or reset link signs the person in with no password yet, so
`RequireAuth` holds them on `SetPassword` until they choose one. Team
invitations go through the same screen.

### Or: an account on the web first, the store on WhatsApp

Somebody can also make an account at `/signup`, with an email and password or
"Continue with Google". An account is a login, not a store. The store is still
opened on WhatsApp, from the number it will run on, because messaging the bot
from that number is what proves the seller has it.

The sign-up form also asks who they are: full name, phone number, and
address (street, town or city, and state, one of the 36 and the FCT). They
travel with the account itself, and a trigger files them in
`account_profiles` when it's created, so they're kept even while the account
waits on its confirmation email (migration 0037). Each person can read and
change only their own row; the Worker reads them for the console, where a
store's page shows its owner's name, phone and address (for a pending store,
the account its sign-up email belongs to).

Owners who never saw that form, because their store was opened on WhatsApp
and its login made at approval, or their account is older than it, are asked
at the top of the dashboard ("Add your details") until they've given them.
"Later" puts the prompt away for a week on that device. Everybody can change
their own details in Settings, under "Your details".

1. Signed in with no store, they land on `/onboarding`. Anybody without a
   name, phone and address on file is asked for them first, "A little about
   you": that's everybody who came in with Google, which brings only a name
   (it starts the form). Then the store itself: its name, type, what it sells,
   the plan, and that plan's terms (`POST /api/signup/details`, kept on the
   code, migration 0067). Somebody can skip that and be asked on WhatsApp
   instead. The last step's button opens WhatsApp with a message already typed that
   carries the account's code, `VW-` and six characters (`GET /api/signup/me`,
   `worker/routes/signup.js`, migration 0036).
2. The bot reads the code, stores the account's email on the sign-up, and
   skips the email question (`signupStep` in `worker/lib/bot.js`). With the
   store filled in, there is nothing left to ask and the message opens it. If
   the terms or the plans changed since, or 30 days went by, it asks. A code
   sent part way through a sign-up links it and asks the same question again.
   A code is used by the first number that sends it, and ignored from any
   other, so a forwarded code can't add a store to somebody's account.
3. Approval works as above, and finds the account already there: the store is
   added to it, with no new login or password link. The onboarding page
   checks back every 20 seconds, says when the store is waiting for approval,
   and opens the dashboard once it's approved.

The Google button appears only once Google is switched on for the Supabase
project: the page asks Supabase's own settings (`/auth/v1/settings`). To
switch it on:

1. In Google Cloud, create an OAuth client (APIs & Services → Credentials →
   Create credentials → OAuth client ID, type "Web application"). Its
   authorised redirect URI is the Supabase project's callback,
   `https://vhmyzawgtstjtavwzpzn.supabase.co/auth/v1/callback`.
2. In Supabase, Authentication → Sign In / Providers → Google: turn it on and
   paste the client ID and secret.
3. In Supabase, Authentication → URL Configuration: the site's address as the
   Site URL, and `https://<site>/dashboard` under Redirect URLs, which is where
   both Google and the confirmation email return people to.

### Advisor findings that are meant to stay

- `public_product()` executable by `anon` — the entire point of it; a shared
  product link has no session behind it.
- `channel_status()`, `current_tenant_ids()`, `has_tenant_role()` executable by
  `authenticated` — the last two are named inside every RLS policy, and a
  policy is evaluated with the caller's own privileges. Revoke them and every
  screen fails with `permission denied for function`.
- `channel_connections` has RLS on and no policy — deliberate. Every column on
  it that matters is a credential; the dashboard reads `channel_status()`.
- `rls_auto_enable()` is Supabase's own event-trigger function, not ours.

Two tables from the old site are deliberately absent. No `cart`, because there
is no storefront to put one on. No web `chat_messages`, because the
conversation happens in WhatsApp, which is the premise.

Anonymous access is one function, not a policy. `public_product(code)` returns
one row by its code; a plain anon `SELECT` on `products` would let anybody walk
every tenant's catalogue. `channel_connections` has RLS on with no policy at
all — every column that matters is a credential — and the Channels screen reads
`channel_status()` instead.

## The Worker

Everything the browser cannot be trusted with. It holds the service key, so it
writes the rows no client may write — commission, escrow release, payouts — and
Postgres has stopped checking tenant scope for it, which is why every query in
`worker/lib/orders.js` names `tenant_id` even where the primary key alone would
be unique.

**The webhook order of operations is the whole thing.** Read the *raw* body,
verify the signature before parsing, re-read the transaction from Paystack
rather than trusting the amount, convert kobo to naira exactly once, and update
only an order still `awaiting_payment`. Paystack signs with your **secret key** —
there is no separate webhook secret — and it retries on any non-2xx, so every
outcome we have actually handled answers 200. A 500 buys a retry storm.

**Idempotency is in the WHERE clause, not in a flag.** `markPaid` matches
`status=eq.awaiting_payment` and `releaseEscrow` matches `escrow_status=eq.held`,
so a replayed delivery updates zero rows and the payout is never written twice.
The test suite delivers the same webhook three times and asserts one payout.

**A payment with no matching order is acknowledged, never invented.** An order
exists because somebody was quoted a price; conjuring one from event metadata
would mean the amount, the product and the tenant all came from a payload.

**Escrow releases on a deadline.** `confirm_deadline` plus an hourly cron, because
a buyer who simply stops replying would otherwise freeze the seller's money — and
a seller who has had that happen once goes back to asking for bank transfers,
which is the behaviour this platform exists to replace.

**Commission is floored, not rounded.** A test found this: gross amounts are not
always whole naira (kobo/100 gives ₦3500.50 readily), and rounding 100% of
₦1234.56 to nearest gives ₦1235 — more than the sale, so the payout went
negative. Flooring keeps commission ≤ gross at any rate and puts the sub-naira
remainder on the seller's side, which is the right direction for a fee to round.

### Not built

The Meta and TikTok OAuth flows answer `501`. Both are gated on an app review
and a platform audit before they can be pointed at anything real, and writing
them blind would produce code that looks finished and has never once run. The
routes are named in `worker/index.js` so the boundary is visible rather than a
404 that reads like a typo.

WAHA was on this list and is not any more — see below.

## Two consoles, not one

The ten screens in the spec are all seller-facing. Multi-tenancy needs a second
console: sellers get `/dashboard/*`, the platform gets `/admin/*`.

**The authorisation model is the interesting part.** Every RLS policy in the
database is strictly tenant-scoped, and none of them has an
`or is_platform_admin()` escape hatch — deliberately. An admin exception in a
policy is a hole in *every* policy at once, and one mistake in that predicate
would open the whole platform to any seller.

So cross-tenant reading does not happen through RLS at all. It happens in the
Worker, under the service key, behind a single check in `worker/lib/operator.js`
which:

1. resolves the caller by asking Supabase who their token belongs to — not by
   decoding the JWT here, which would mean trusting a signature we never verified
2. looks them up in `platform_admins`, a table with RLS on and **no policy at
   all**, so no client role can read it

The browser is never asked whether it is an admin. It is told what it may see,
and a client that lies about step 1 fails step 1. `RequireOperator` in the
bundle only avoids drawing a console to somebody whose every request would 403 —
editing it in devtools gets you an empty shell.

**Its own door and its own session.** The console is the admin team's, not a
room inside a store. It signs in at `/admin/login` with a Supabase client of
its own (`consoleSupabase`, storage key `ut-console-auth`, see
`src/lib/adminAuth.jsx`), so being signed in to a store opens nothing here,
signing out of the console leaves the store signed in, and no store dashboard
links to it. A sign-in link that lands under `/admin` is read only by the
console's client.

**The admin team is managed in the console** (`/admin/team`, migration 0025).
Owners add people by email: somebody new gets a one-time link to choose a
password, shown once to copy or send on WhatsApp, and somebody with an account
signs in with the password they have. Owners change levels, remove people, and
make a new sign-in link for anybody who has lost theirs. Nobody can change
their own access, so the platform can never lose its last owner, and every
change is in the audit log.

**Two levels.** `support` can look and can resolve disputes; `owner` can also
move money and change what a tenant pays. "Can read every customer's orders" and
"can release forty thousand naira" should not be the same grant.

**Everything an operator changes is audited**, and `operator_audit` rejects
UPDATE and DELETE at the database — even under the service key. A record that
can be tidied afterwards is not evidence of anything.

**Refunds go back to the buyer's card through Paystack** (`worker/lib/refunds.js`,
migration 0026), and only while Vendwyze still holds the payment: held in
escrow, or (without escrow) before the store's payout has been sent. Once the
payment has been released to the store there is no refund; the buyer opens a
dispute, and deciding it for the buyer records the decision for the store and
buyer to settle. So a refund never takes money back from a store. Refunds come
from the store (owner or manager, on the order page), from a dispute, or from
the release queue; the last two need an owner on the admin team. Full refunds
only, one per order, less Paystack's processing fee: Paystack keeps its fee on
a refund, and that is the buyer's cost, not the store's or the platform's.
Vendwyze waives its commission. A refund Paystack refuses (usually a short
balance) stays decided and is retried from the console's Refunds page.

## Status

What is live (each through a merged PR, with tests; `npm test` runs them all
without a network, WAHA or Paystack):

- **Onboarding over WhatsApp** on the platform number: business name, thrift
  store or brand, category, plan, email, commission terms (`commission-v1`).
  The store can list while it waits; the operator approves in the console,
  which creates the owner's login and sends it on WhatsApp.
- **Listing**: by WhatsApp (photo → name → price → condition) or from the
  dashboard (photos uploaded from the browser into the store's own folder).
  Posting to the store's WhatsApp Status, automatically or on demand.
- **Items brought to thrift stores**: people message the store's own number
  starting with SELL; the store reviews them under "Items to review", sets its
  price and approves; the seller is told on WhatsApp.
- **The owner's menu** on the platform number: STORE, REVIEW, DASHBOARD, and
  `LINK <code> <price> <buyer's number>` for a payment link only that buyer
  can pay.
- **Public pages**: homepage, store pages, product pages (above).
- **Checkout**: Buy now and payment links → Paystack → order paid, item off
  sale, owner and buyer told on WhatsApp, escrow link for escrow plans.
- **One buyer at a time for each item**: pressing Pay holds the item for 15
  minutes, and every route shows "Payment in progress" meanwhile
  (`worker/lib/reservations.js`, migration 0032). See item 1 under "Before live
  money".
- **Paying stores**: the owner adds a bank account (checked with the bank
  through Paystack; only the last four digits are kept), and payouts go out as
  Paystack transfers automatically (at once on Starter, on release for escrow),
  settled by Paystack's transfer webhooks and retried hourly.
- **What stores owe consignors**: when an item someone brought the store sells
  (through checkout or "Mark as sold"), a database trigger records the asking
  price as owed; the consignor is told on WhatsApp, and the store's "Mark paid"
  tells them again once it has paid them.
- **Plan fees**: ₦10,000 / ₦25,000 / ₦75,000 a month for Starter / Growth /
  Business, free for the first 14 days from approval. An invoice is raised 3
  days before each period; the owner is reminded on WhatsApp before the due
  day, on it, and 3 days after; unpaid 7 days after, the store is paused
  (public pages answer "paused", checkout and SELL intake stop) until paid.
  Paying is a link each month, or a saved card charged automatically when
  "Renew automatically" is on (migration 0024; the card's authorization stays
  in a table only the Worker can read). The operator can set a store's price
  (0 for free) and record a payment made outside Paystack.
- **Checkout inside WhatsApp** (Growth and Business): on the store's own
  number, a buyer sends *BUY <code>* (pre-typed by the product page's "Buy on
  WhatsApp" button and printed on every Status post), or replies to a Status
  post, and builds a cart; then a name, a delivery address, and one Paystack
  link for everything (`worker/lib/cart.js`, `worker/lib/cartCheckout.js`,
  migration 0028). Each item becomes its own order, with its own escrow,
  dispute and refund; one that sold in the meantime is refunded at once. The
  bot answers only its own words (BUY, CHECKOUT, CART, REMOVE, CANCEL, PAY),
  and when the owner types in a chat it steps back from it for 12 hours —
  unless the next message is BUY or SELL, which is somebody asking for the
  bot by name and always gets through. A reply to a Status post is matched by
  the post's own WhatsApp ID first (`status_posts`), falling back to the BUY
  code in its caption; a plain "how much?" or "is it still available?" is
  answered directly, anything else about it is left for the owner. The
  Channels page has a "Resume bot" card: which chats are on hold, who each is
  with and what the owner typed, and a button to hand a chat (or all of them)
  back to the bot early (`GET/POST /api/waha/holds*`). "Buy" on its own, or
  "cart" with nothing in it, is told how to buy: send BUY and a code (a real
  one from the store), with the store's page. WhatsApp buttons aren't used:
  WAHA's NOWEB engine doesn't send them, and WhatsApp only shows them
  reliably through its official Cloud API.
- **Changing plan and upgrade nudges**: the store owner picks a plan on the
  Billing page. Up is immediate once they pay the difference for the rest of
  the paid month (free on the trial); down waits for the end of the paid
  month (`worker/lib/planChange.js`, migration 0027). A card on the dashboard,
  and a WhatsApp message at most once a fortnight (9am Lagos), suggest the next
  plan when a store opens a screen its plan lacks, sells something over
  ₦50,000 on Starter, or passes a month's sales or listings
  (`worker/lib/nudges.js`). Never to a store that is overdue, on an agreed
  price, or moving down.
- **Refunds**: from the order page, a dispute or the release queue, back to the
  buyer's card through Paystack less Paystack's fee, only while the payment is
  still held. Paystack's `refund.*` webhooks settle them. A payment for an item
  that had already sold is refunded automatically and in full, with Vendwyze
  paying the fee, and the store is not paid for it (item 2 under "Before
  live money").
- **The operator console** at `/admin`, with its own login at `/admin/login`
  and an Admin team page: approvals, plans and commission, store
  details, a look inside each store, payouts (pause, retry), escrow release,
  disputes, platform WhatsApp health, a Money page for payments nobody can
  match and payouts or refunds that aren't getting through, a daily check of
  the books against Paystack, and an append-only audit log.
- **Security boundaries**: RLS is strictly tenant-scoped with no admin
  exception; operator access is checked in the Worker only; store owners can
  change only name, logo, colour and number on their store (migration 0022).
- **Where consignors are paid** (`worker/lib/consignorBank.js`, migration
  0031): after every item somebody sends while we have no account for them
  (in full the first time, a short reminder after), the bot on the store's
  number asks for their bank and account number only; Paystack's account lookup supplies the
  name, which they confirm with YES. The rules are told in that same message:
  a change must be to an account in the **same name** as the first (compared
  by name parts, in any order, since banks print names differently), at most
  **twice in 6 months**, confirmed by them on WhatsApp **about 2 hours after
  they ask** (so the question reaches the phone after whoever asked may have
  put it down; the hourly sweep sends it, between 2 and 3 hours) and
  **approved by the store**. It takes effect when both have said yes; a
  confirmation unanswered for 2 days lapses, and "NO, it wasn't me" cancels
  it and warns the owner. *BANK* on the store's number starts a change. Items
  to review shows the owner and managers where to pay each consignor, and the
  changes waiting for their approval.
- **Store payout account reminder**: until a store has added the bank account
  its sales are paid into (the dashboard's Payouts page), every listing made
  on WhatsApp ends with a reminder and the link to add it.
- **Share kit** for Instagram, TikTok and Facebook: since none of the three
  can be posted to automatically yet (below), the dashboard's Share button and
  the bot's *SHARE* command hand the seller an item's photos and a caption
  with the price and its link, ready to post by hand
  (`src/lib/shareKit.js`, `src/components/ShareSheet.jsx`). "Post to
  Facebook" needs no approval, since it only opens Facebook's own link
  sharer; the item page's link preview supplies the photo and price.

## Before live money

Decided after an outside review of this README, to be done one at a time and
in this order, before Paystack is switched to live (item 4 below). All six were
built in PR #47; a second review of `main` before it merged added the amount
check under item 2, the Worker's named columns (see "The data layer") and the
name "reservation" under item 1.

**What is true is `main`'s code and migrations.** This README describes them,
and a claim here that isn't in `main` is a bug in the README. Work that is on a
branch is described as being in its pull request until that merges.

1. **One buyer at a time for each item.** *Done in PR #47*
   (`worker/lib/reservations.js`, migration 0032). When a buyer has entered
   their details and pressed Pay, the item is reserved for them for 15
   minutes, before an order or a Paystack page exists. Everyone else sees
   "Payment in progress" instead of the Pay button: on the product page, on a
   payment link, and for WhatsApp BUY. The link page says "Paid" once the item
   has sold, and the button comes back if the payment doesn't go through. The
   reservation is on the product, not the link, so every route checks the
   same thing, and taking it is a single conditional update, so two buyers
   pressing Pay at once can't both get it. (Called a reservation because
   "hold" already means a chat the bot has stepped back from; the columns
   keep their first names, `products.held_by_ref`, `held_by_buyer` and
   `held_until`.)
   - A reservation is never cleared by a timer. When one has run out, the
     next buyer to press Pay first asks Paystack whether that payment went
     through; if it did, it is settled there and then and the item shows as
     sold.
   - The buyer who is paying can press Pay again with the same number and is
     sent back to the same Paystack page, not a second payment.
   - One payment at a time per phone number per store.
   - A listing can have several in stock (`quantity_available`, set in the
     listing editor). A payment takes one, and the listing comes off sale only
     at zero; `orders.stock_taken` (migration 0055) says which orders took one,
     so a refund that relists puts exactly that one back. The reservation is
     still on the whole listing, so buyers of a listing with five pay one
     after another, not side by side.
   - A WhatsApp cart reserves each of its items under the cart's reference.
     An item somebody else is paying for is left out of the link and the
     buyer is told, the same way a sold item already was. Cancelling or
     replacing the cart puts its items straight back. Asking for the link
     again checks the cart still has everything; if not, it offers a new link
     for the rest.
   - A reservation running out is not the end of that payment: the order
     stays awaiting payment, so a Paystack page left open can still be paid.
     If someone else has the item by then, that is item 2.
2. **A late second payment is refunded in full, and nobody is credited.**
   *Done in PR #47* (`settle()` and `lateSale()` in
   `worker/routes/checkout.js`, migration 0033). A Paystack page left open
   past its reservation can still be paid after someone else has bought the
   item. A payment is now recorded first, then the item is taken off sale for it, and only then is the store owed
   anything. If the item had already gone, no payout is created, no
   commission is taken, and the buyer is refunded automatically and in full:
   Vendwyze carries Paystack's fee, recorded on the refund as `platform_fee`.
   The same applies to an item in a WhatsApp cart and to escrow stores. The
   buyer is told their full amount is on its way (allow 3 to 10 working
   days), and the store that nothing is needed from it. A refund Paystack
   refuses is left failed for the operator to retry, and the buyer is told
   Vendwyze will refund them. Still to confirm with Paystack: whether a
   bank-transfer payment can be refunded without the buyer's account details.
   - Only the price is ever a sale. A payment for any other amount (Paystack's
     `amount`, or its `requested_amount` when the account passes its fee on
     to the buyer) is not settled: nothing is sold, nothing is owed, and it
     goes to the Money page as an amount that differs, for a person to refund
     or settle. The same check covers a WhatsApp cart's total, and every path
     that settles: the webhook, the return page, reconciliation, and taking
     over a lapsed reservation.
3. **Money problems visible in `/admin`.** *Done in PR #47* (the Money page,
   `worker/lib/problems.js`, migration 0034). One page lists everything about
   money that needs a person, and the overview's "Needs attention" counts link
   to it:
   - payments nobody can match: Paystack took money against a reference no
     order, cart or plan fee has, or one that couldn't be applied (short, or
     unreadable). These used to reach only the Worker's logs; they are now
     kept in `payment_problems`, once per reference however often Paystack
     sends them;
   - payouts not getting through: refused by Paystack, out of attempts, or
     sent over a day ago with no word back, with Retry;
   - refunds that failed, with Retry, automatic ones marked as in full;
   - calls to the Paystack webhook it did not sign, one row a day. A run of
     these usually means `PAYSTACK_SECRET_KEY` is not the key of the account
     sending webhooks, which turns every real payment away.
   Anyone on the admin team can look; owners act, and "Mark sorted" needs a
   line on what was done, which goes in the audit log. A problem Paystack
   sends again after that opens again. WhatsApp webhook health was already on
   the overview, from `webhook_activity`.
4. **Refund policy stated where sellers choose a plan.** *Done in PR #47.*
   The bot's plan list, the terms a seller accepts (now `terms-v3`, so it is clear who
   agreed to which) and the homepage's pricing all say it: on Starter the
   store is paid the same day, so after that a complaint is between the store
   and the buyer; on Growth and Business the payment is held until the buyer
   confirms delivery, or for 7 days, and can be refunded until then. The terms
   also say a payment for an item already sold is refunded in full at no cost
   to the store. Two things found on the way, and fixed:
   - The 7-day release ran even with a dispute open, so a buyer who
     complained on day 6 could lose their refund on day 7. The sweep now
     leaves a hold alone while its order has an open dispute
     (`worker/routes/escrow.js`).
   - Every store and product page said "Payment protected by Vendwyze", which
     isn't so on Starter. They now say "Secure payment through Vendwyze", and
     refund refusals no longer tell buyers to "open a dispute", which only a
     store can do.
5. **Daily reconciliation.** *Done in PR #47* (`worker/lib/reconcile.js`,
   migration 0035). Every morning at 4am Lagos time, or from "Check now" on the Money
   page, the Worker lists Paystack's successful payments and its transfers for
   the past week and compares them with our records:
   - A payment Paystack took that nobody applied (its webhook was lost, and
     the buyer never came back to the return page) is settled, through the
     same code the webhook runs, and the buyer and store are told as usual.
     So is a WhatsApp cart or plan fee in the same state.
   - A transfer whose outcome we missed is recorded: a success marks the
     payout paid, a failure or reversal puts it back to be retried.
   - Everything else goes to the Money page: a payment no order, cart or plan
     fee has; one for a cancelled order; an amount that differs; an order or
     plan fee we have as paid in the last 48 hours that Paystack has no
     successful payment for (each asked about on its own first); a payout we
     have as paid that Paystack failed or has no transfer for; a transfer out
     of the balance that isn't one of our payouts.
   Each run is kept in `reconciliation_runs`. The Money page shows the last
   one, and the overview warns if the check failed or hasn't run in over a
   day. Paystack's list endpoints are paged 100 at a time; a week with more
   than 5,000 payments stops the check with an error rather than check part.
6. **Payment links for one buyer.** *Done in PR #47*
   (`worker/lib/paylinks.js`). A link carries a price agreed in chat, often a discount, so it now works only
   for the buyer's WhatsApp number it was made for: `LINK JBU4PE 30k
   08031234567` on WhatsApp, or the number field beside the price in the
   dashboard. The link holds an HMAC fingerprint of the number, not the
   number (a link's contents are readable by whoever has it), and its last
   four digits, which its page shows so the right buyer knows it's theirs.
   Any other number is refused at Pay before the item is held, so a forwarded
   link can't keep it from the buyer it was meant for. Links sent before this
   change name no buyer and keep working until they expire, three days on.

Considered and not doing:

- **A ledger keyed on Paystack event IDs.** Paystack's webhooks carry no
  unique event ID. Replays are already handled by the payment reference and by
  updating only an order still awaiting payment.
- **A full money ledger.** `payouts`, `payout_items` and `refunds` already
  trace every movement by reference. Worth doing later, not before launch.
- **Several people signing off each refund.** Too much process at this size.

## Planned, not built

From the spec, this README's earlier notes, and decisions made while building:

1. **Instagram and Facebook posting** (Growth+), and **TikTok** (Business): the
   OAuth routes answer `501`. Each needs a Meta App Review or TikTok audit,
   with weeks of lead time, before it can be built against anything real. Until
   then, sellers post by hand using the share kit above.
2. **Business extras**: WooCommerce catalogue sync, AI image match ("is this in
   stock?"), a dedicated support bot, a structured dispute workflow.
3. **Smaller photos for store pages**: every size shows the one upload, up to
   1600 pixels wide. Once `vendwyze.com` is on Cloudflare, its image resizing can
   send a phone a small one.
4. **Live payments**: switch Paystack from test to live once the business
   account is verified (Transfers enabled, OTP off for API transfers), and
   once the list under "Before live money" is done.
5. **AI cost: prices not set yet on the photo-review service** (the Worker's
   are in `wrangler.jsonc`). The photo-review
   service records every call in `ai_usage` (patched and restarted; the file
   before that patch is `photo_review_worker.py.bak2`), but without prices
   `cost_usd` stays empty — the tokens are kept, so it can be worked out
   later. To finish: add `OPENAI_PRICE_INPUT_PER_M`,
   `OPENAI_PRICE_CACHED_PER_M` and `OPENAI_PRICE_OUTPUT_PER_M` (your model's
   prices from openai.com/api/pricing) to `/opt/vendwyze-photo-check/.env`,
   then `sudo systemctl restart vendwyze-photo-review`.
6. **A photo stage with no AI** (guided, one shot at a time), if the per-item
   cost ever outweighs it — see "What the AI costs" above.
7. **Photo quality per store** (Relaxed / Standard / Strict): size, light and
   blur thresholds are platform-wide in the photo-check service today.
8. **Loose ends from the photo-review setup**: rotate the WAHA webhook secrets
   that were pasted into a chat; move the photo-check URL off
   `wa.prodeegee.com` to a Vendwyze domain once there is one.
9. **The AI choosing the category** from the first photo, instead of the
   seller, if the "wrong category" notes (0044) show sellers often pick wrong.
   It would mean asking for one photo before the shot list.

## Setup

Worker secrets (`npx wrangler versions secret put NAME`, then
`npx wrangler versions deploy`):

| Secret | What for |
|---|---|
| `SUPABASE_SERVICE_KEY` | everything the Worker writes |
| `TOKEN_SECRET` | signed links: payment links, escrow confirmation |
| `PAYSTACK_SECRET_KEY` | checkout, transfers, and verifying Paystack's webhooks |
| `WAHA_URL`, `WAHA_API_KEY`, `WAHA_SESSION`, `WAHA_WEBHOOK_SECRET` | WhatsApp (see `deploy/waha/`) |

In Paystack, point the webhook at `/api/paystack/webhook`: it carries both
`charge.success` (orders and plan fees alike), the `transfer.*` events and the
`refund.*` events. Refunds, like transfers, are drawn from the Paystack balance. The
hourly cron raises plan invoices, sends reminders, charges saved cards and
pauses stores that stay unpaid; it needs nothing beyond the secrets above. For live transfers, enable
Transfers, turn off OTP for API transfers, and keep enough balance to pay out,
because transfers are drawn from the Paystack balance.

Set-password links never use Supabase's own one-time link, which anything that
opens it spends (WAHA and WhatsApp open every link they send to build a
preview). They go to our `/welcome` (stores) or `/admin/welcome` (the console)
with the token in the fragment, and that page redeems it only when the person
presses Continue (`worker/lib/accounts.js`, `src/pages/Welcome.jsx`). Somebody
whose link was already used replies *PASSWORD* to the platform number for a new
one; the console can also make one from a store's Team card or the Admin team
page. In Supabase, under Authentication → URL Configuration, set the Site URL to
the site's address, since a link Supabase itself sends falls back to it.

A store's own WhatsApp session is subscribed to `message.any` (not just
`message`), which also carries what the store sends: that is how the bot
notices the owner answering a chat. Stores linked before this was added are
updated the next time the Channels page checks their WhatsApp (WAHA restarts
the session once to apply it).

`PUBLIC_ORIGIN` is not a secret. It is the origin in every link the product
sends, and it is set in `wrangler.jsonc` under `vars` (the workers.dev address
for now; change it when the Vendwyze domain is attached). The hourly cron needs
it: it has no request to take a host from, so without it the plan-fee
reminders and upgrade nudges it sends had no address in their links.
