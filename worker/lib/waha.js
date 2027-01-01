// WAHA — the WhatsApp HTTP API, self-hosted.
//
// Every WAHA-specific URL and payload shape lives in this file and nowhere
// else, so a WAHA upgrade that moves an endpoint is one file to correct rather
// than a hunt through the bot.
//
// The paths and payloads below were read from WAHA's own source
// (devlikeapro/waha, `core` branch) rather than recalled:
//
//   @Controller('api/sessions')          sessions.controller.ts
//   @Controller('api/:session/status')   status.controller.ts
//   @Controller('api/:session/auth')     auth.controller.ts  (GET qr)
//   POST /api/sendText { chatId, text, session }            README
//   RemoteFile { url, mimetype, filename? }                 files.dto.ts
//   SessionConfig { webhooks: [{ url, events, hmac?, customHeaders? }] }
//
// Including the API key header, which is read in
// core/auth/HeaderOrQueryApiKeyStrategy.ts as `req.headers['x-api-key']`.
// Express lower-cases header names, so the casing here is cosmetic.
import { db } from './supabase.js';

const API_KEY_HEADER = 'X-Api-Key';

// A chat id is the phone number without a `+`, suffixed. Group chats use
// @g.us; the bot only ever talks to individuals.
export function chatId(phone) {
  const digits = String(phone ?? '').replace(/[^\d]/g, '');
  if (!digits) return null;
  return `${digits}@c.us`;
}

export function phoneFromChatId(id) {
  const m = /^(\d+)@(c\.us|s\.whatsapp\.net)$/.exec(String(id ?? ''));
  return m ? m[1] : null;
}

// The phone number behind a chat, which is what a store is registered by.
//
// A privacy id (…@lid) says nothing about the number, so WAHA is asked for the
// mapping it keeps — which on the NOWEB engine exists only when the session
// was linked with the store on (see deploy/waha/pair.sh). Null when WAHA has
// no answer; the caller decides what an unidentifiable sender gets.
//
// A 4xx is a standing answer, not a blip: retrying cannot turn a missing
// mapping or a disabled store into a number, so it is logged with WAHA's own
// explanation and treated as "unknown". Anything else throws, so the webhook
// fails before recording anything and WAHA's retry gets another go.
export async function phoneFor(cfg, session, chat) {
  if (!String(chat ?? '').endsWith('@lid')) return phoneFromChatId(chat);

  const call = client(cfg);
  try {
    const found = await call(
      `/api/${encodeURIComponent(session)}/lids/${encodeURIComponent(chat)}`
    );
    return phoneFromChatId(found?.pn);
  } catch (err) {
    if (err instanceof WahaError && err.status >= 400 && err.status < 500) {
      if (err.status !== 404) {
        console.warn('waha lid lookup refused:', err.status, String(err.body ?? '').slice(0, 200));
      }
      return null;
    }
    throw err;
  }
}

export class WahaError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function client(cfg) {
  if (!cfg.wahaUrl) throw new WahaError('WAHA is not configured', 503, null);

  return async function call(path, { method = 'GET', body, raw = false } = {}) {
    const res = await fetch(`${cfg.wahaUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.wahaKey ? { [API_KEY_HEADER]: cfg.wahaKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new WahaError(`WAHA ${res.status} on ${method} ${path}`, res.status, text);
    }
    if (raw) return res;
    // DELETE and some POSTs answer 204.
    if (res.status === 204) return null;
    return res.json().catch(() => null);
  };
}

// ── SESSIONS ─────────────────────────────────────────────────────────────────

// One session per tenant, named after the tenant's slug so that a session seen
// in WAHA's own dashboard is identifiable without a lookup.
//
// Everything below takes a session *name* rather than a tenant, because the
// platform's own session has no tenant behind it — it is one number that every
// seller messages. Callers that hold a tenant pass tenants.waha_session, which
// is authoritative: a slug that changed later must not silently rename a
// session that WAHA still knows by the old one.
export function sessionName(tenant) {
  return `ut-${tenant.slug}`;
}

// Creating a session also tells WAHA where to deliver events and what secret
// to carry when it does.
//
// The secret goes in a custom header rather than relying on WAHA's HMAC
// option: a shared secret we generate, store per tenant and compare ourselves
// is one mechanism under our control, where the HMAC's header name and digest
// vary between WAHA versions and editions.
export async function createSession(cfg, tenant, { webhookUrl, secret }) {
  const call = client(cfg);

  return call('/api/sessions', {
    method: 'POST',
    body: {
      name: sessionName(tenant),
      config: {
        // Only the events the bot acts on. Subscribing to everything means
        // paying for, logging and rate-limiting a firehose of presence and
        // typing notifications nothing reads.
        webhooks: [
          {
            url: webhookUrl,
            // message.any rather than message: it also carries what the store
            // sends, which is how the bot steps back when the owner answers a
            // chat themselves.
            events: ['message.any', 'session.status', 'call.received'],
            customHeaders: [{ name: 'X-Thrift-Secret', value: secret }],
          },
        ],
        metadata: { tenant_id: tenant.id, tenant_slug: tenant.slug },
        // The store's own contacts, kept by NOWEB, are what turn a hidden
        // (@lid) sender into a number the store can call back — see
        // phoneFor(). No full history sync: this is a real, busy WhatsApp,
        // and only the mapping is wanted.
        noweb: { store: { enabled: true, fullSync: false } },
      },
    },
  });
}

// One of Vendwyze's own numbers, set up as deploy/waha/pair.sh does it: full
// sync, because the bot has to turn a hidden sender into the number a store is
// registered by.
const platformConfig = ({ webhookUrl, secret }) => ({
  webhooks: [{ url: webhookUrl, events: ['message', 'session.status'], customHeaders: [{ name: 'X-Thrift-Secret', value: secret }] }],
  noweb: { store: { enabled: true, fullSync: true } },
});

export async function createPlatformSession(cfg, session, hook) {
  return client(cfg)('/api/sessions', { method: 'POST', body: { name: session, config: platformConfig(hook) } });
}

// One that is linked, pointed here again. It keeps its login, and restarts.
export async function updatePlatformSession(cfg, session, hook) {
  return client(cfg)(`/api/sessions/${encodeURIComponent(session)}`, { method: 'PUT', body: { config: platformConfig(hook) } });
}

// A session ready to show a QR: made, or made again, then started. `create`
// makes it.
//
// STARTING counts as dead here: Link is only offered again once a session has
// sat in STARTING for a minute without a QR, and starting one that is already
// starting does nothing, so without this nobody could ever get past it.
//
// A dead session is made again from nothing, the way the first link was: one
// that WhatsApp logged out keeps its old login, and stopping and starting it
// just fails again without ever showing a QR. If it cannot be made again, fall
// back to stopping it, which WAHA requires before it will start a session that
// failed.
export async function openForLinking(cfg, name, create) {
  const ignoreRefusal = (err) => {
    if (!(err instanceof WahaError)) throw err;
  };
  const existing = await getSession(cfg, name);
  if (!existing) {
    await create();
  } else if (['FAILED', 'STOPPED', 'STARTING'].includes(existing.status)) {
    try {
      await deleteSession(cfg, name);
      await create();
    } catch (err) {
      ignoreRefusal(err);
      console.warn('waha session rebuild failed, restarting it instead:', err.message);
      await stopSession(cfg, name).catch(ignoreRefusal);
    }
  }
  // Starting a session that is already running is a 4xx, not a problem.
  await startSession(cfg, name).catch(ignoreRefusal);
}

// Every session WAHA has, running or not: [{ name, status, me }].
export async function listSessions(cfg) {
  const call = client(cfg);
  const found = await call('/api/sessions?all=true');
  return Array.isArray(found) ? found : [];
}

// A store linked before checkout-in-WhatsApp has the old event list. Brought
// up to date the next time anybody looks at its WhatsApp (the Channels page),
// once: WAHA restarts the session to apply it.
export async function ensureStoreWebhook(cfg, tenant, { webhookUrl, secret }) {
  const session = await getSession(cfg, sessionName(tenant));
  const hooks = session?.config?.webhooks ?? [];
  if (!session || hooks.some((h) => (h.events ?? []).includes('message.any'))) return false;
  const call = client(cfg);
  await call(`/api/sessions/${encodeURIComponent(sessionName(tenant))}`, {
    method: 'PUT',
    body: {
      config: {
        ...(session.config ?? {}),
        webhooks: [
          {
            url: webhookUrl,
            events: ['message.any', 'session.status'],
            customHeaders: [{ name: 'X-Thrift-Secret', value: secret }],
          },
        ],
      },
    },
  });
  return true;
}

// A session linked before calls were answered does not send call events.
// Adds the one event to the hook it already has, keeping its address and its
// secret, so nothing needs to be known about either. WAHA restarts the session
// to apply it, which is a few seconds, and once: after this the event is there.
// True if it had to be added.
export async function ensureCallEvents(cfg, session) {
  const found = await getSession(cfg, session);
  const hooks = found?.config?.webhooks ?? [];
  const target = hooks.find((h) => (h.events ?? []).includes('message.any'));
  if (!found || !target || (target.events ?? []).includes('call.received')) return false;
  const call = client(cfg);
  await call(`/api/sessions/${encodeURIComponent(session)}`, {
    method: 'PUT',
    body: {
      config: {
        ...(found.config ?? {}),
        webhooks: hooks.map((h) => (h === target ? { ...h, events: [...h.events, 'call.received'] } : h)),
      },
    },
  });
  return true;
}

export async function getSession(cfg, session) {
  const call = client(cfg);
  try {
    return await call(`/api/sessions/${encodeURIComponent(session)}`);
  } catch (err) {
    // A session that has never been created is a 404, which is a state to
    // report rather than an error to propagate — the Channels screen wants to
    // say "not linked", not to fail.
    if (err instanceof WahaError && err.status === 404) return null;
    throw err;
  }
}

export async function startSession(cfg, session) {
  const call = client(cfg);
  return call(`/api/sessions/${encodeURIComponent(session)}/start`, { method: 'POST' });
}

export async function stopSession(cfg, session) {
  const call = client(cfg);
  return call(`/api/sessions/${encodeURIComponent(session)}/stop`, { method: 'POST' });
}

export async function deleteSession(cfg, session) {
  const call = client(cfg);
  return call(`/api/sessions/${encodeURIComponent(session)}`, { method: 'DELETE' });
}

// The QR the seller scans, as a data URL.
//
// Returned inline rather than proxied as an image, because an <img src> cannot
// carry an Authorization header and this endpoint has to be behind one — a QR
// code is a login. It is also short-lived: WAHA rotates it every twenty
// seconds or so, which is why the Channels screen re-fetches rather than
// caching one.
export async function getQR(cfg, session) {
  const call = client(cfg);

  try {
    const res = await call(`/api/${encodeURIComponent(session)}/auth/qr`, { raw: true });
    // WAHA answers with the picture itself, or, depending on its version and
    // the Accept header it is given, as JSON: { mimetype, data: <base64> }.
    // Wrapping JSON bytes up as a PNG shows a broken image, so tell them apart.
    if ((res.headers.get('content-type') ?? '').includes('json')) {
      const body = await res.json().catch(() => null);
      const data = typeof body?.data === 'string' ? body.data.replace(/\s/g, '') : '';
      const mime = /^image\/(png|jpeg|gif|webp)$/.test(body?.mimetype ?? '') ? body.mimetype : 'image/png';
      return data ? `data:${mime};base64,${data}` : null;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.byteLength) return null;
    return `data:image/png;base64,${base64(bytes)}`;
  } catch (err) {
    // A session that is already paired, still starting, or stopped has no QR
    // to give. That is a state, not a failure — the caller reports the status
    // it already has.
    if (err instanceof WahaError) return null;
    throw err;
  }
}

// The 8-character code that links a device without a QR: the owner types it
// into WhatsApp → Linked devices → Link with phone number instead. WAHA only
// gives one while the session is waiting to be linked (SCAN_QR_CODE), and the
// code belongs to the number it was asked for, so that has to be the WhatsApp
// that is being linked. Null when WAHA answers without a code.
export async function requestPairingCode(cfg, session, phone) {
  const call = client(cfg);
  const res = await call(`/api/${encodeURIComponent(session)}/auth/request-code`, {
    method: 'POST',
    body: { phoneNumber: phone },
  });
  const code = typeof res?.code === 'string' ? res.code.trim() : '';
  return code || null;
}

// Chunked, because btoa(String.fromCharCode(...bytes)) spreads every byte into
// an argument list and blows the stack on anything but a tiny input. A QR PNG
// is small; this is here so it stays correct if something larger is ever
// encoded.
function base64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// ── PACE ─────────────────────────────────────────────────────────────────────
//
// WhatsApp bans numbers that send like a machine, and WAHA is not an official
// client, so each number sends one message at a time with a gap in between.
// The gaps are kept in the database (whatsapp_send_slot, migration 0058),
// because two Workers can be sending from the same number at once.
//
// A cold message goes to somebody who hasn't written to the number first. It
// waits far longer, and only so many may go in a day.

const GAP_MS = 1_200;
const COLD_GAP_MS = 20_000;
// A reply is never held longer than this, however busy the number is.
const MAX_REPLY_WAIT_MS = 8_000;

// False when today's cold messages are used up; otherwise waits its turn. If
// the database can't say, the message goes.
export async function sendSlot(cfg, session, { cold = false } = {}) {
  if (!cfg.supabaseUrl || !cfg.serviceKey) return true;
  const gap = (cold ? COLD_GAP_MS : GAP_MS) * (1 + Math.random() * 0.6);
  let slot;
  try {
    slot = await db(cfg).rpc('whatsapp_send_slot', { p_session: session, p_gap_ms: Math.round(gap), p_cold: cold });
  } catch (err) {
    console.warn('no send slot:', err?.message ?? err);
    return true;
  }
  if (slot?.refused) return false;
  const wait = Math.min(Number(slot?.wait_ms) || 0, cold ? 600_000 : MAX_REPLY_WAIT_MS);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return true;
}

// ── MESSAGES ─────────────────────────────────────────────────────────────────

// "typing…" in the chat until the next message is sent, which clears it.
export async function startTyping(cfg, session, to) {
  const call = client(cfg);
  return call('/api/startTyping', { method: 'POST', body: { session, chatId: to } });
}

// A beat before a reply, longer for a longer one, so the bot reads as somebody
// answering rather than as an instant echo. Brief on purpose: long enough to
// be seen, never long enough to feel slow.
export function typingDelay(cfg, text) {
  if (cfg.wahaTypingMs != null) return Math.max(0, cfg.wahaTypingMs);
  return Math.min(1800, Math.max(800, 600 + String(text ?? '').length * 12));
}

// `replyTo`, a WhatsApp message id, sends it as a reply quoting that message:
// the one way to say *which* of four photos sent together was the blurry one.
export async function sendText(cfg, session, to, text, { replyTo } = {}) {
  const call = client(cfg);
  await sendSlot(cfg, session);
  return call('/api/sendText', {
    method: 'POST',
    body: { session, chatId: to, text, ...(replyTo ? { reply_to: replyTo } : {}) },
  });
}

// Declines a call that is ringing: `from` and `id` are the call event's own.
// A message WhatsApp says carries a photo, but whose file WAHA had not fetched
// when it told us (no media, or media with an error and no url). Asked for once
// more, with the download. → { url, mimetype } or null.
export async function messageMedia(cfg, session, chatId, messageId) {
  const call = client(cfg);
  const m = await call(
    `/api/${encodeURIComponent(session)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}?downloadMedia=true`
  );
  return m?.media?.url ? { url: m.media.url, mimetype: m.media.mimetype ?? null } : null;
}

// What this session itself last said in a chat, newest first: [{ body }].
// Read from WAHA's own store, which the platform session keeps (see
// deploy/waha/pair.sh); a chat it has no record of answers []. Only the
// session's own messages come back, whoever sent them through it.
export async function recentOwnMessages(cfg, session, chat, limit = 20) {
  const call = client(cfg);
  const found = await call(
    `/api/${encodeURIComponent(session)}/chats/${encodeURIComponent(chat)}/messages?limit=${limit}&downloadMedia=false`
  );
  return (Array.isArray(found) ? found : [])
    .filter((m) => m?.fromMe === true)
    .map((m) => ({ body: typeof m.body === 'string' ? m.body : '' }));
}

export async function rejectCall(cfg, session, { from, id }) {
  const call = client(cfg);
  return call('/api/rejectCall', { method: 'POST', body: { session, from, id } });
}

// A photo in a chat, by URL (WAHA fetches it). Used for the share kit.
export async function sendImage(cfg, session, to, { url, caption = '', mimetype = 'image/jpeg' }) {
  const call = client(cfg);
  await sendSlot(cfg, session);
  return call('/api/sendImage', {
    method: 'POST',
    body: { session, chatId: to, file: { url, mimetype, filename: 'item.jpg' }, caption },
  });
}

// ── WHATSAPP STATUS ──────────────────────────────────────────────────────────

// The Starter tier's entire distribution channel, and the reason product
// images live in Supabase storage behind public URLs: WAHA takes a RemoteFile,
// so nothing has to be uploaded twice.
//
// Always the tenant's own session, never the platform's — Status goes to the
// seller's contacts, which is the whole point and is impossible from a number
// those contacts have never saved.
//
// Returns the post's message ID, or null when it can't be had: WAHA hands out
// an ID to post under (status/new-message-id), and failing that the post's
// own answer may carry one. A reply to the post quotes this ID.
export async function postImageStatus(cfg, session, { url, caption, mimetype = 'image/jpeg' }) {
  const call = client(cfg);
  const base = `/api/${encodeURIComponent(session)}/status`;

  const planned = await call(`${base}/new-message-id`)
    .then((r) => r?.id ?? null)
    .catch(() => null);

  await sendSlot(cfg, session);
  const sent = await call(`${base}/image`, {
    method: 'POST',
    body: {
      ...(planned ? { id: planned } : {}),
      file: { url, mimetype, filename: 'listing.jpg' },
      caption,
    },
  });
  const answered = [sent?.key?.id, sent?.id?.id, sent?.id?._serialized, sent?.id].find((v) => typeof v === 'string' && v);
  return bareMessageId(planned ?? answered ?? null);
}

export async function postTextStatus(cfg, session, { text, backgroundColor = '#12301E' }) {
  const call = client(cfg);

  return call(`/api/${encodeURIComponent(session)}/status/text`, {
    method: 'POST',
    body: { text, backgroundColor, font: 0, linkPreview: true },
  });
}

// ── INBOUND ──────────────────────────────────────────────────────────────────

// WAHA's event envelope, read defensively.
//
// The payload shape differs between WAHA's engines (WEBJS, NOWEB, GOWS) and
// has changed across versions, so this reads what it needs with fallbacks
// rather than destructuring a shape it cannot verify. A message the bot cannot
// understand should be ignored, not crash the webhook — WAHA retries failures,
// and a crash loop on one malformed event stalls every other message.
export function parseEvent(body) {
  if (!body || typeof body !== 'object') return null;

  const event = body.event ?? body.type ?? null;
  const session = body.session ?? null;
  const p = body.payload ?? body.data ?? {};

  if (event === 'session.status') {
    return {
      kind: 'status',
      session,
      status: p.status ?? p.state ?? null,
    };
  }

  // Somebody ringing the number. Only for stores that ask for it (routes/waha.js):
  // WhatsApp calls cannot be answered by a bot, only explained.
  if (event === 'call.received') {
    const from = p.from ?? null;
    if (!from || !/@(c\.us|lid)$/.test(String(from)) || p.isGroup === true) return null;
    return { kind: 'call', session, id: p.id ?? null, from: String(from), video: p.isVideo === true };
  }

  // 'message' is what the platform session sends; a store's own session sends
  // 'message.any', which also carries the messages the store sends.
  if (event !== 'message' && event !== 'message.any') return null;

  // WAHA marks the store's own outgoing messages with fromMe. Never answered
  // (that would be the bot answering itself); on a store's number they are
  // how the bot knows the owner has stepped into a chat (routes/waha.js).
  if (p.fromMe === true) {
    if (event !== 'message.any') return null;
    const to = [p.to, p._data?.key?.remoteJid, p.chatId].find((x) => /@(c\.us|lid)$/.test(String(x ?? '')));
    if (!to) return null;
    return {
      kind: 'outgoing',
      session,
      to: String(to),
      body: typeof p.body === 'string' ? p.body : '',
      // 'api' for what the bot sent through WAHA, 'app' for the owner's
      // phone, where the engine says so.
      source: p.source ?? null,
    };
  }

  // A person's chat is addressed by phone number (…@c.us) or, more and more,
  // by WhatsApp's privacy id (…@lid), which hides the number — see phoneFor().
  // Groups, Status broadcasts and channels are not a seller talking to the bot.
  const from = p.from ?? p.chatId ?? null;
  if (!from || !/@(c\.us|lid)$/.test(String(from))) return null;

  return {
    kind: 'message',
    session,
    id: p.id?.id ?? p.id ?? p._data?.id?.id ?? null,
    // WhatsApp's own send time, in seconds. It survives a webhook retry
    // unchanged, which makes it the fallback identity for an engine that does
    // not give a message id — see the dedup in routes/waha.js.
    timestamp: Number(p.timestamp ?? p.t ?? 0) || null,
    from: String(from),
    body: typeof p.body === 'string' ? p.body : (p.text ?? ''),
    hasMedia: Boolean(p.hasMedia ?? p.media ?? false),
    mediaUrl: p.media?.url ?? p.mediaUrl ?? null,
    mimetype: p.media?.mimetype ?? p.mimetype ?? null,
    // The message this one replies to, if any: for a reply to a Status post,
    // the post's caption, which names the item (lib/cart.js).
    quoted: quotedText(p),
    // And that message's WhatsApp ID. A Status post Vendwyze made is saved
    // under its ID (status_posts), which names the item even when the caption
    // doesn't come through.
    quotedId: quotedId(p),
  };
}

function quoteContext(p) {
  return (
    p._data?.message?.extendedTextMessage?.contextInfo ??
    p._data?.message?.imageMessage?.contextInfo ??
    p._data?.contextInfo ??
    null
  );
}

// WAHA gives the bare ID (BAE5…) on NOWEB and a serialised one
// (false_status@broadcast_BAE5…_…@c.us) elsewhere; the bare part is what a
// post is saved under.
export function bareMessageId(id) {
  if (id == null || id === '') return null;
  const s = String(id);
  if (!s.includes('_')) return s;
  const parts = s.split('_');
  // true_<chat>_<id> or true_<chat>_<id>_<participant>
  return parts[2] || parts.at(-1) || null;
}

function quotedId(p) {
  return bareMessageId(p.replyTo?.id ?? quoteContext(p)?.stanzaId ?? null);
}

function quotedText(p) {
  if (typeof p.replyTo?.body === 'string' && p.replyTo.body) return p.replyTo.body;
  const q = quoteContext(p)?.quotedMessage;
  if (!q) return null;
  return (
    q.imageMessage?.caption ??
    q.videoMessage?.caption ??
    q.extendedTextMessage?.text ??
    q.conversation ??
    null
  );
}
