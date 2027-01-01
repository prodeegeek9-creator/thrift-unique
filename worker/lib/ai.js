import { db } from './supabase.js';
import { markDown, markUp } from './health.js';

// The AI, for everything that uses it: OpenAI, asked for JSON of a given shape
// or to write down what somebody said.
//
// Which models, and what they cost, are settings (wrangler.jsonc `vars`). A
// call that fails throws AiError with a few words on why, and the caller
// carries on without it: nothing here may stop a listing.

export const DEFAULT_MODEL = 'gpt-6-luna';
export const DEFAULT_TRANSCRIBE_MODEL = 'gpt-transcribe';

const API = 'https://api.openai.com/v1';

export class AiError extends Error {}

// The models that think first spend the answer's tokens on it unless told not
// to. Older ones refuse the setting.
export const effortFor = (model) => (/^gpt-(5\.[1-9]|[6-9])/.test(model) ? { reasoning_effort: 'none' } : {});

// What OpenAI said was wrong, in a few words and never with a key in it.
export function reason(text) {
  let message = '';
  try {
    message = JSON.parse(text)?.error?.message ?? '';
  } catch { /* not JSON */ }
  return String(message).replace(/sk-[A-Za-z0-9_*.-]+/g, 'sk-…').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// What a call cost, when the prices are set.
export function cost(cfg, input, cached, output) {
  const { priceInput, priceCached, priceOutput } = cfg;
  if (![priceInput, priceCached, priceOutput].every((n) => Number.isFinite(n))) return null;
  return Number((((input - cached) * priceInput + cached * priceCached + output * priceOutput) / 1e6).toFixed(6));
}

// A key that expired, an account out of money or a model switched off fails
// every call from then on, so it is recorded for the console and its alert.
// A timeout or one bad request isn't.
const LASTING = [401, 403, 404, 429];
let knownDown = false;

export async function noteRefusal(cfg, status, said) {
  if (!LASTING.includes(status)) return;
  knownDown = true;
  await markDown(cfg, 'openai', said);
}

async function call(cfg, path, init, timeout) {
  if (!cfg.openaiKey) throw new AiError('no OpenAI key');
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${cfg.openaiKey}` },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new AiError(`could not reach OpenAI (${String(err?.message ?? err).slice(0, 80)})`);
  }
  if (!res.ok) {
    const why = reason(await res.text().catch(() => ''));
    const said = `OpenAI said HTTP ${res.status}${why ? `: ${why}` : ''}`;
    await noteRefusal(cfg, res.status, said);
    throw new AiError(said);
  }
  // Another isolate may have been the one that saw it fail: the minute cron
  // asks the database (routes/healthCheck.js).
  if (knownDown) {
    knownDown = false;
    await markUp(cfg, 'openai');
  }
  return res.json().catch(() => {
    throw new AiError("OpenAI's answer could not be read");
  });
}

// Does it answer again? Asked only while it is down, and with a real question:
// an account out of money can still look at its models.
export async function checkKey(cfg) {
  const model = cfg.aiModel || DEFAULT_MODEL;
  await call(cfg, '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, ...effortFor(model), messages: [{ role: 'user', content: 'Reply with OK.' }], max_completion_tokens: 16 }),
  }, 15_000);
}

// Every call is a line in the AI log. Never fails its caller.
async function record(cfg, { tenantId, purpose }, usage) {
  if (!tenantId) return;
  try {
    await db(cfg).insert('ai_usage', { tenant_id: tenantId, purpose, ...usage }, { returning: false });
  } catch (err) {
    console.warn('ai usage not recorded:', err?.message ?? err);
  }
}

// Ask for JSON matching `schema` (OpenAI's strict structured output: every
// property required, no extras). `system` is ours; `user` is what people
// said, and only ever data. images: [{ bytes, type }].
export async function askJson(cfg, { tenantId, purpose, name, system, user, images = [], schema, maxTokens = 1500, timeout = 25_000 }) {
  const model = cfg.aiModel || DEFAULT_MODEL;
  const detail = cfg.aiImageDetail || 'low';
  const body = await call(
    cfg,
    '/chat/completions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        ...effortFor(model),
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: [
              { type: 'text', text: user },
              ...images.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.type};base64,${toBase64(p.bytes)}`, detail } })),
            ],
          },
        ],
        response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } },
        max_completion_tokens: maxTokens,
      }),
    },
    timeout
  );

  const text = body?.choices?.[0]?.message?.content;
  const input = body?.usage?.prompt_tokens ?? 0;
  const cached = body?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const output = body?.usage?.completion_tokens ?? 0;
  await record(cfg, { tenantId, purpose }, {
    model: body?.model || model,
    images: images.length,
    input_tokens: input,
    cached_tokens: cached,
    output_tokens: output,
    cost_usd: cost(cfg, input, cached, output),
    image_detail: images.length ? detail : null,
    prompt: user.slice(0, 20_000),
    response: typeof text === 'string' ? text.slice(0, 20_000) : null,
  });

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* said below */ }
  throw new AiError("OpenAI's answer could not be read");
}

const EXTENSION = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/quicktime': 'mp4', 'video/3gpp': 'mp4', 'video/webm': 'webm' };

// What was said in a voice note or a video. '' for silence.
export async function transcribe(cfg, { tenantId, purpose, bytes, type, context }) {
  const model = cfg.aiTranscribeModel || DEFAULT_TRANSCRIBE_MODEL;
  const plain = String(type ?? '').split(';')[0].trim().toLowerCase();
  const form = new FormData();
  form.set('model', model);
  form.set('file', new File([bytes], `message.${EXTENSION[plain] ?? 'ogg'}`, { type: plain || 'audio/ogg' }));
  if (context) form.set('prompt', context);
  const body = await call(cfg, '/audio/transcriptions', { method: 'POST', body: form }, 30_000);

  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const seconds = Number(body?.usage?.seconds ?? body?.duration);
  await record(cfg, { tenantId, purpose }, {
    model,
    images: 0,
    input_tokens: body?.usage?.input_tokens ?? 0,
    output_tokens: body?.usage?.output_tokens ?? 0,
    cost_usd:
      Number.isFinite(seconds) && Number.isFinite(cfg.priceTranscribe) ? Number(((seconds / 60) * cfg.priceTranscribe).toFixed(6)) : null,
    prompt: Number.isFinite(seconds) ? `${Math.round(seconds)} seconds of audio` : 'Audio',
    response: text.slice(0, 20_000),
  });
  return text;
}
