import { require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { AiError, askJson, transcribe } from '../lib/ai.js';
import { fetchMedia, MediaError, storeBytes, storeVideo, MAX_VIDEO } from '../lib/media.js';
import { messageMedia } from '../lib/waha.js';
import { saveListing } from '../lib/saveListing.js';
import { consumeUsage, entitlements, refusalIn } from '../lib/limits.js';
import { isPlatformSession } from '../lib/platformNumbers.js';
import { MAX_IMAGES, staleness } from '../lib/bot.js';
import {
  AI_STATES, MAX_VIDEOS, SAY, SCHEMA, SYSTEM, commandAnswer, commandTurn, draftsFrom, fieldsFor, missingIn, nextInQueue, plainAnswer, present,
  promptFor, stockMessage, withHeard,
} from '../lib/aiListing.js';
import { afterListed, guidedTurn, persist, say } from './waha.js';

// Listings by AI, on Vendwyze's own WhatsApp number.
//
// Three photos and a voice note arrive as four webhooks at once and mean one
// thing, so each message is put in bot_inbox (migration 0058) and its webhook
// waits for the chat to go quiet. Whoever finds it quiet takes the lot and
// answers once. What is understood is lib/aiListing.js; this file fetches,
// saves and sends.
//
// A store has it when its `ai_listing` feature is on and there is an OpenAI
// key. Without either, or when the AI fails, the question-by-question flow
// (guidedTurn in routes/waha.js) takes over: a seller can always list.

const GUIDED_STATES = ['photo', 'title', 'price', 'condition', 'review'];
// How long to wait for more: photos upload one by one, text doesn't.
const QUIET_MEDIA_MS = 5_000;
const QUIET_IDLE_MS = 3_000;
const QUIET_TEXT_MS = 1_500;
const LEASE_SECONDS = 150;
const MAX_PHOTOS = 12;
const MAX_CATALOG = 200;
const KEEP_DAYS = 7;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chatQuery = (tenant, chat) => `tenant_id=eq.${tenant.id}&chat_id=eq.${encodeURIComponent(chat)}`;
const conversationOf = (cfg, tenant, chat) =>
  db(cfg).one('bot_conversations', `${chatQuery(tenant, chat)}&select=state,draft,updated_at`);

function kindOf(event) {
  if (!event.hasMedia) return 'text';
  const type = String(event.mimetype ?? '');
  if (type.startsWith('image/') || (!type && event.mediaUrl)) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return 'other';
}

async function aiListingOn(cfg, tenant) {
  if (!cfg.openaiKey) return false;
  const row = await db(cfg)
    .one('tenant_features', `tenant_id=eq.${tenant.id}&flag=eq.ai_listing&select=enabled`)
    .catch(() => null);
  return Boolean(row?.enabled);
}

// True when the message was taken, and by then answered. Called by the
// webhook, once the message is known not to be a repeat.
export async function takeForAi(cfg, tenant, event, externalId, ctx) {
  if (!(await aiListingOn(cfg, tenant))) return false;

  // Part way through the questions, which finish as they started.
  const conversation = await conversationOf(cfg, tenant, event.from);
  const state = staleness(conversation, {}) ? 'idle' : conversation?.state;
  if (GUIDED_STATES.includes(state)) return false;

  const kind = kindOf(event);
  try {
    await db(cfg).insert(
      'bot_inbox',
      {
        tenant_id: tenant.id,
        chat_id: event.from,
        session: cfg.wahaSession,
        external_id: externalId,
        kind,
        body: event.body || null,
        media_url: event.mediaUrl ?? null,
        mimetype: event.mimetype ?? null,
        ...(event.timestamp ? { sent_at: new Date(event.timestamp * 1000).toISOString() } : {}),
      },
      { onConflict: 'external_id', returning: false }
    );
  } catch (err) {
    console.error('inbox:', err?.message ?? err);
    return false;
  }

  const quiet = cfg.aiQuietMs ?? (kind !== 'text' ? QUIET_MEDIA_MS : AI_STATES.includes(state) ? QUIET_TEXT_MS : QUIET_IDLE_MS);
  // Held open so the answer isn't cut short, and kept going if WAHA hangs up.
  const turn = answerWhenQuiet(cfg, tenant, event.from, quiet).catch((err) => console.error('ai turn:', err?.stack ?? err));
  ctx?.waitUntil?.(turn);
  await turn;
  return true;
}

async function answerWhenQuiet(cfg, tenant, chat, quiet) {
  // Bounded: a chat that never stops is picked up by its next message.
  for (let i = 0; i < 5; i += 1) {
    // A little over, so that the wait is never found a hair too short.
    if (quiet > 0) await sleep(quiet + 200);
    const rows = await db(cfg).rpc('claim_bot_turn', { p_tenant: tenant.id, p_chat: chat, p_quiet_ms: quiet, p_lease_seconds: LEASE_SECONDS });
    // Something newer arrived, and its own webhook will answer; or somebody
    // else is answering, and looks again when they finish.
    if (!rows?.length) return;
    await answer(cfg, tenant, chat, rows);
    const more = await db(cfg).one('bot_inbox', `${chatQuery(tenant, chat)}&done_at=is.null&select=id`);
    if (!more) return;
  }
}

// ── ONE TURN ─────────────────────────────────────────────────────────────────

async function answer(cfg, tenant, chat, rows) {
  const turn = new Turn(cfg, tenant, chat, rows);
  try {
    await turn.run();
  } catch (err) {
    // Left open: the cron tries again when the lease runs out, unless the
    // seller has already been answered.
    console.error('ai answer:', err?.stack ?? err);
  }
}

class Turn {
  constructor(cfg, tenant, chat, rows) {
    Object.assign(this, { cfg, tenant, chat, rows });
    // The same on a second try, so the listing is only counted once.
    this.ref = `listing:${rows[0].external_id}`;
  }

  async run() {
    const { cfg, tenant, chat, rows } = this;
    this.conversation = await conversationOf(cfg, tenant, chat);
    this.state = staleness(this.conversation, {}) || !AI_STATES.includes(this.conversation?.state) ? 'idle' : this.conversation.state;
    this.draft = this.state === 'idle' ? null : this.conversation.draft ?? null;
    this.templates = await loadTemplates(cfg, tenant.id);
    await Promise.all(rows.map((r) => this.complete(r)));

    const typed = rows.map((r) => r.body?.trim()).filter(Boolean);
    const onlyText = rows.every((r) => r.kind === 'text' || r.kind === 'other');

    if (this.state === 'idle' && onlyText) {
      // The menu, links, passwords and sharing stay as they are.
      if (typed.length <= 1 && (!typed.length || isMenuWord(typed[0]))) return this.guided();
      if (typed.length === 1 && isStart(typed[0])) return this.finish({ state: 'idle', draft: {}, replies: [SAY.start] });
    }

    // Each listing started is counted; a store with none left is asked the
    // questions instead, without spending anything first. Words alone may be
    // a question or a sale, which aren't counted.
    if (this.state === 'idle' && !onlyText && !(await this.allowed())) return this.guided(SAY.lastOne(cfg.publicOrigin));

    if (this.draft && onlyText && typed.length === 1) {
      const done = await this.plain(typed[0]);
      if (done) return undefined;
    }

    const media = await this.gather();
    const texts = [...typed, ...media.spoken];
    const heard = media.spoken.join(' ');
    this.problems = media.problems;

    // A voice note that only says "yes", or the price.
    if (this.draft && !media.images.length && !media.videos.length && texts.length === 1) {
      const done = await this.plain(texts[0]);
      if (done) return undefined;
    }
    if (!texts.length && !media.images.length && !media.videos.length) {
      const replies = this.problems.length ? this.problems : [SAY.start];
      return this.finish({ state: this.conversation?.state ?? 'idle', draft: this.conversation?.draft ?? {}, replies });
    }

    // Something new while a change was waiting for its YES: the change is off.
    if (this.state === 'ai_command') {
      this.state = 'idle';
      this.draft = null;
    }
    const catalog = await this.catalog();

    let result;
    try {
      result = await askJson(cfg, {
        tenantId: tenant.id,
        purpose: 'listing_chat',
        name: 'shop_message',
        system: SYSTEM,
        user: promptFor({ tenant, templates: this.templates, catalog, sections: await this.sections(), draft: this.draft, texts, photos: media.images.length, videos: media.videos.length }),
        images: media.images,
        schema: SCHEMA,
        maxTokens: 3000,
      });
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      console.error('listing chat:', err.message);
      return this.withoutAi(media, texts);
    }

    const hasMedia = media.images.length + media.videos.length > 0;
    if (!this.draft && !hasMedia) {
      if (result.intent === 'change_item') return this.finish(commandTurn({ ...result.change, items: result.items }, catalog));
      if (result.intent === 'stock_question') {
        const total = catalog.length < MAX_CATALOG ? catalog.length : await this.countItems();
        return this.finish({ state: 'idle', draft: {}, replies: [stockMessage(result.items, catalog, { total })] });
      }
      if (result.intent !== 'listing') return this.guided();
    }
    // Chat in the middle of a listing that changes nothing in it.
    if (this.draft && !hasMedia && result.intent !== 'listing') {
      return this.finish(present(this.draft, this.templates, catalog, { heard }));
    }

    return this.listing(result, media, texts, heard, catalog);
  }

  async listing(result, media, texts, heard, catalog) {
    const { cfg, tenant, templates } = this;
    const images = await this.keep(media.images);
    const spoke = texts.length > 0 || Boolean(this.draft?.heard?.length);
    const { drafts, left } = draftsFrom(result, templates, { current: this.draft, images, videos: media.videos, spoke });

    // Every listing after the one in progress is a new one to count.
    const kept = [];
    let refused = false;
    for (const [i, draft] of drafts.entries()) {
      if (this.draft && i === 0) {
        kept.push(draft);
        continue;
      }
      const used = refused ? { ok: false } : await consumeUsage(cfg, tenant.id, 'ai_listings', `${this.ref}:${i}`);
      if (used?.ok === false) refused = true;
      else kept.push(draft);
    }
    if (!kept.length) return this.guided(SAY.lastOne(cfg.publicOrigin));

    const [first, ...rest] = kept;
    const current = withHeard({ ...this.draft, ...first, queue: [...(this.draft?.queue ?? []), ...rest] }, texts);
    const next = present(current, templates, catalog, { heard, left });
    if (refused) next.replies.push(SAY.lastOne(cfg.publicOrigin));
    return this.finish(next);
  }

  // A word the bot itself offered, or the one thing it asked for.
  async plain(text) {
    const { cfg, templates } = this;
    if (this.state === 'ai_command') {
      const catalog = await this.catalog();
      const result = commandAnswer(this.draft, text, catalog);
      if (!result) return false;
      if (result.apply) await this.change(result.apply);
      else await this.finish(result);
      return true;
    }

    const said = plainAnswer(this.state, this.draft, text, templates);
    if (!said) return false;
    switch (said.type) {
      case 'cancel': {
        const next = nextInQueue(this.draft, templates, await this.catalog());
        await this.finish({ ...next, replies: [SAY.cancelled, ...next.replies] });
        return true;
      }
      case 'say':
        await this.finish({ state: this.state, draft: this.draft, replies: [said.reply] });
        return true;
      case 'show':
        await this.finish(present(this.draft, templates, await this.catalog()));
        return true;
      case 'update':
        await this.finish(present(withHeard({ ...this.draft, item: said.item }, [text]), templates, await this.catalog()));
        return true;
      case 'publish':
        await this.save({ status: 'active', negotiable: said.negotiable });
        return true;
      case 'save_draft':
        await this.save({ status: 'draft' });
        return true;
      default:
        console.error('unknown answer', said.type, cfg.wahaSession);
        return false;
    }
  }

  // The conversation moves on before the listing is saved, so a second "yes"
  // can't make a second listing. If the save fails, it is put back.
  async save({ status, negotiable }) {
    const { cfg, tenant, chat, templates, draft } = this;
    if (status === 'active' && missingIn(draft, templates).length) return this.finish(present(draft, templates, await this.catalog()));

    const next = nextInQueue(draft, templates, await this.catalog());
    await this.settle(next);

    let product;
    try {
      product = await saveListing(cfg, tenant.id, fieldsFor(draft, templates, { status, negotiable }), { source: 'whatsapp' });
    } catch (err) {
      const refused = refusalIn(err);
      if (!refused) console.error('listing insert failed:', err?.message ?? err);
      await persist(cfg, tenant, chat, {}, { state: this.state, draft });
      await this.send([
        refused
          ? `${refused.message}${cfg.publicOrigin ? `\n\n${cfg.publicOrigin}/billing` : ''}\n\nReply *DRAFT* to save this one for later.`
          : 'Something went wrong saving that. Reply *YES* to try again.',
      ]);
      return undefined;
    }

    if (status === 'active') await afterListed(cfg, tenant, chat, product);
    else {
      const where = cfg.publicOrigin ? `\n${cfg.publicOrigin}/dashboard/listings?status=draft` : '';
      await this.send([`📝 *${product.title}* is saved as a draft. Buyers can't see it. Finish it on your dashboard when you're ready:${where}`]);
    }
    await this.send(next.replies);
    return undefined;
  }

  // A confirmed change to something already listed.
  async change({ product, patch, done }) {
    const { cfg, tenant } = this;
    await this.settle({ state: 'idle', draft: {} });
    try {
      // Against the stock the seller was shown: one may have sold since.
      await saveListing(cfg, tenant.id, patch, { id: product.id, source: 'whatsapp', expectQuantity: product.quantity_available });
    } catch (err) {
      const stale = refusalIn(err)?.hint === 'stock_changed';
      if (!stale) console.error('listing change failed:', err?.message ?? err);
      await this.send([stale ? `*${product.title}* has just changed: one may have sold. Tell me again what to do.` : "I couldn't make that change. Please try again in a moment."]);
      return;
    }
    await this.send([done]);
  }

  // ── what was sent ──────────────────────────────────────────────────────────

  // Photos and videos fetched, and whatever was said in voice notes written
  // down. One that fails loses itself, not the rest.
  async gather() {
    const { cfg, tenant } = this;
    const out = { images: [], videos: [], spoken: [], problems: [] };
    const problem = (text) => !out.problems.includes(text) && out.problems.push(text);
    const spokenIn = (file) =>
      transcribe(cfg, { tenantId: tenant.id, purpose: 'listing_voice', ...file, context: 'A Nigerian shop owner describing something for sale: what it is, the price in naira, its condition.' });

    // In order, a few at a time: a dozen photos at once is a lot of memory.
    const rows = this.rows.filter((r) => ['image', 'audio', 'video'].includes(r.kind));
    const photos = rows.filter((r) => r.kind === 'image').slice(0, MAX_PHOTOS);
    for (let i = 0; i < photos.length; i += 4) {
      const some = await Promise.all(photos.slice(i, i + 4).map((r) => this.fetch(r).catch((err) => logged('photo', err))));
      for (const file of some) {
        if (file?.type.startsWith('image/')) out.images.push(file);
        else problem(SAY.photoFailed);
      }
    }
    for (const row of rows.filter((r) => r.kind === 'audio')) {
      try {
        const said = await spokenIn(await this.fetch(row, MAX_VIDEO));
        if (said) out.spoken.push(said);
        else problem(SAY.voice);
      } catch (err) {
        logged('voice note', err);
        problem(SAY.voice);
      }
    }
    for (const row of rows.filter((r) => r.kind === 'video')) {
      try {
        const file = await this.fetch(row, MAX_VIDEO);
        out.videos.push(await storeVideo(cfg, tenant.id, file.bytes, file.type));
        // Often silent, or only noise.
        const said = await spokenIn(file).catch((err) => logged('video sound', err));
        if (said) out.spoken.push(said);
      } catch (err) {
        logged('video', err);
        problem(SAY.videoFailed);
      }
    }
    return out;
  }

  // A message that came before WAHA had its file: asked for again.
  async complete(row) {
    if (row.kind === 'text' || row.media_url) return;
    for (let i = 0; i < 3 && !row.media_url; i += 1) {
      if (i) await sleep(this.cfg.mediaRetryMs);
      const found = await messageMedia(this.cfg, row.session, this.chat, row.external_id).catch((err) => logged('media lookup', err));
      if (!found) continue;
      row.media_url = found.url;
      row.mimetype ??= found.mimetype;
      row.kind = kindOf({ hasMedia: true, mediaUrl: row.media_url, mimetype: row.mimetype });
    }
  }

  fetch(row, max) {
    return fetchMedia(this.cfg, { url: row.media_url, mimetype: row.mimetype }, max);
  }

  // Into the store's own folder, as the listing will show them.
  async keep(images) {
    const paths = await Promise.all(images.map((p) => storeBytes(this.cfg, this.tenant.id, p.bytes, p.type).catch((err) => logged('photo save', err))));
    if (paths.some((p) => !p)) this.problems.push(SAY.photoFailed);
    return paths;
  }

  // ── when the AI can't ──────────────────────────────────────────────────────

  async withoutAi(media, texts) {
    if (!this.draft) {
      // Nothing started yet: the questions, from the top. A voice note can't
      // answer them.
      if (this.rows.every((r) => r.kind === 'audio' || r.kind === 'video')) {
        return this.finish({ state: 'idle', draft: {}, replies: [`${SAY.slow}\n\nSend a photo of the item to start.`] });
      }
      return this.guided();
    }
    const images = (await this.keep(media.images)).filter(Boolean);
    const draft = withHeard({
      ...this.draft,
      images: [...this.draft.images, ...images].slice(0, MAX_IMAGES),
      videos: [...this.draft.videos, ...media.videos].slice(0, MAX_VIDEOS),
      one_at_a_time: true,
    }, texts);
    const next = present(draft, this.templates, [], { oneAtATime: true });
    return this.finish({ ...next, replies: [`${SAY.slow}\n\n${next.replies[0]}`] });
  }

  // The same messages through the question-by-question flow.
  async guided(first) {
    const { cfg, tenant, chat, rows } = this;
    await this.done();
    if (this.draft) await persist(cfg, tenant, chat, {}, { state: 'idle', draft: {} });
    if (first) await say(cfg, tenant, chat, first);
    for (const row of rows) {
      await guidedTurn(cfg, tenant, {
        kind: 'message', session: row.session, from: chat, id: row.external_id, body: row.body ?? '',
        hasMedia: row.kind !== 'text', mediaUrl: row.media_url, mimetype: row.mimetype,
      });
    }
  }

  // ── small things ───────────────────────────────────────────────────────────

  async allowed() {
    const found = await entitlements(this.cfg, this.tenant.id).catch(() => null);
    const limit = found?.limits?.find((l) => l.meter === 'ai_listings');
    return !limit || limit.allowance == null || limit.used < limit.allowance || limit.topup > 0;
  }

  async catalog() {
    this.items ??= await db(this.cfg).select(
      'products',
      `tenant_id=eq.${this.tenant.id}&status=eq.active&select=id,public_code,title,price,quantity_available,held_until&order=created_at.desc&limit=${MAX_CATALOG}`
    );
    return this.items;
  }

  // The shop's own categories, so a new item joins one instead of starting
  // another. Nothing depends on them, so a failed read is no reason to stop.
  async sections() {
    const rows = await db(this.cfg)
      .select('products', `tenant_id=eq.${this.tenant.id}&category=not.is.null&select=category&order=created_at.desc&limit=200`)
      .catch(() => []);
    return [...new Set(rows.map((r) => r.category))].slice(0, 30);
  }

  async countItems() {
    const rows = await db(this.cfg).select('products', `tenant_id=eq.${this.tenant.id}&status=eq.active&select=id&limit=1000`);
    return rows.length;
  }

  // Saved, and the messages marked as answered, before anything is sent.
  async settle(result) {
    await persist(this.cfg, this.tenant, this.chat, this.conversation, result);
    await this.done();
  }

  async done() {
    await db(this.cfg).update('bot_inbox', `id=in.(${this.rows.map((r) => r.id).join(',')})`, { done_at: new Date().toISOString() }, { returning: false });
  }

  async finish(result) {
    await this.settle(result);
    const problems = (this.problems ?? []).filter((p) => !result.replies.includes(p));
    await this.send([...problems, ...result.replies]);
  }

  async send(replies) {
    for (const reply of replies) await say(this.cfg, this.tenant, this.chat, reply);
  }
}

function logged(what, err) {
  console.warn(`${what} failed:`, err instanceof MediaError ? err.message : err?.message ?? err);
  return null;
}

// The words the menu answers to (lib/bot.js), as whole messages: "store" is
// the menu's, "store these shoes at 20k" isn't.
const MENU = /^(hi|hello|hey|hiya|good (morning|afternoon|evening)|menu|help|start|cancel|stop|store|shop|my store|my shop|store link|my link|review|reviews|submissions|pending|items to review|dashboard|log ?in|sign ?in|password|(reset|forgot|new|set)( my)? password|share(\s+[a-z0-9]{4,10})?)\s*[.!?]*$/i;
const PAY_LINK = /^(link|pay|paylink|payment link)(\s+[a-z0-9]{4,10}(\s+.+)?)?$/i;
const SET_UP = /set ?up (my|a) store|open (my|a) store/i;
const isMenuWord = (text) => MENU.test(text) || PAY_LINK.test(text) || SET_UP.test(text);
// As the dashboard's "Add on WhatsApp" button types it (src/lib/whatsapp.js),
// with the store's name on a line of its own.
const isStart = (text) =>
  /^((hi|hello)[!,.]?\s*)?(i want to |i'd like to )?(list|sell|add|post)( (a |an )?(new )?(item|something|product))?\s*[.!]*$/i.test(text.replace(/\n\s*store: *[a-z0-9-]+\s*$/i, ''));

// The kinds of listing this store can make, with their fields.
export async function loadTemplates(cfg, tenantId) {
  const rows = await db(cfg).select(
    'listing_templates',
    `or=(tenant_id.is.null,tenant_id.eq.${tenantId})&active=eq.true&select=id,name,version,uses_condition,title_example&order=sort_order.asc,name.asc`
  );
  if (!rows?.length) return [];
  const versions = await db(cfg).select('listing_template_versions', `template_id=in.(${rows.map((t) => t.id).join(',')})&select=template_id,version,fields`);
  return rows.map((t) => ({ ...t, fields: versions.find((v) => v.template_id === t.id && v.version === t.version)?.fields ?? [] }));
}

// ── THE CRON ─────────────────────────────────────────────────────────────────

const TENANT = 'id,slug,name,tier,status,store_type,whatsapp_number,waha_session,waha_status,billing_status,paid_until,plan_price,addons_fee,auto_renew';

// Chats whose Worker died before answering.
export async function finishWaitingChats(env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin ??= originOf(null, cfg);
  const waiting = await db(cfg).rpc('waiting_bot_chats', { p_limit: 5 });
  for (const { tenant_id: id, chat_id: chat } of waiting ?? []) {
    const [tenant, last] = await Promise.all([
      db(cfg).one('tenants', `id=eq.${id}&select=${TENANT}`),
      db(cfg).one('bot_inbox', `tenant_id=eq.${id}&chat_id=eq.${encodeURIComponent(chat)}&done_at=is.null&select=session&order=id.desc`),
    ]);
    if (!tenant || !last) continue;
    // From the number they wrote to.
    const own = { ...cfg, wahaSession: isPlatformSession(cfg, last.session) ? last.session : cfg.wahaSession };
    await answerWhenQuiet(own, tenant, chat, 0);
  }
  return waiting?.length ?? 0;
}

export async function forgetOldInbox(env, now = new Date()) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  await db(cfg).del('bot_inbox', `done_at=lt.${new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString()}`);
}
