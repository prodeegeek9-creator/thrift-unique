// Calling a store's own website.
//
// The address was typed by a seller, so it is checked before anything is sent
// to it: public, https, a real domain name, and nothing of ours. A redirect is
// never followed with a key in hand, except between example.com and
// www.example.com.

// kind: 'auth'     it no longer accepts our key: the store has to connect again
//       'gone'     that listing isn't there any more
//       'refused'  it understood, and won't: trying again won't help
//       'down'     no proper answer: worth trying again
export class SiteError extends Error {
  constructor(kind, message, { code = null, data = null } = {}) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.data = data;
  }
}

const PRIVATE_NAMES = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|example|invalid|onion|arpa)$/i;

const hostOf = (url) => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

// The URL if it is one we may call, else null.
export function publicUrlOnly(input, cfg = {}) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
  // A name with a dot and a top-level domain of letters: no IP address, in any
  // of the ways of writing one, and no single-word machine name.
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+(xn--[a-z0-9-]+|[a-z]{2,})$/.test(host)) return null;
  if (PRIVATE_NAMES.test(host)) return null;
  const ours = [cfg.publicOrigin, cfg.supabaseUrl, cfg.wahaUrl, cfg.photoCheckUrl].map(hostOf);
  if (ours.includes(host)) return null;
  return url;
}

// What a seller types ("myshop.com", "http://www.myshop.com/wp-admin/…") as
// the address of the site. null if it can't be one.
export function siteAddress(input, cfg, { exact = false } = {}) {
  const typed = String(input ?? '').trim();
  if (!typed || typed.length > 400 || /\s/.test(typed)) return null;
  const url = publicUrlOnly(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed.replace(/^http:/i, 'https:') : `https://${typed}`, cfg);
  if (!url) return null;
  url.hash = '';
  if (exact) return url.href;
  url.search = '';
  const path = url.pathname.replace(/\/(wp-admin|wp-login\.php|wp-json|index\.php)(\/.*)?$/i, '').replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

const bare = (host) => host.replace(/^www\./, '');
const MAX_BODY = 4 * 1024 * 1024;

async function readBody(res) {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BODY) throw new SiteError('down', 'The website sent too much back');
  const text = await res.text();
  if (text.length > MAX_BODY) throw new SiteError('down', 'The website sent too much back');
  return text;
}

// One call, as JSON. `calls` is counted on cfg for siteSync.js: a Worker may
// only make so many in one go.
export async function callSite(cfg, address, { method = 'GET', headers = {}, body, raw = false, timeout = 45_000 } = {}) {
  let url = publicUrlOnly(address, cfg);
  if (!url) throw new SiteError('refused', "That isn't a public https:// address");
  const payload = body === undefined ? undefined : raw ? body : JSON.stringify(body);

  let res;
  for (let hops = 0; ; hops += 1) {
    cfg.siteCalls = (cfg.siteCalls ?? 0) + 1;
    try {
      res = await fetch(url.href, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Vendwyze/1.0',
          ...(payload !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: payload,
      });
    } catch (err) {
      throw new SiteError('down', err?.name === 'TimeoutError' ? 'The website took too long to answer' : "The website didn't answer");
    }
    if (![301, 302, 303, 307, 308].includes(res.status)) break;
    await res.body?.cancel?.();
    const next = publicUrlOnly(new URL(res.headers.get('location') ?? '', url).href, cfg);
    if (!next || bare(next.hostname) !== bare(url.hostname)) throw new SiteError('refused', 'The website sends visitors to another address. Connect that one instead.');
    // Anything but a read would arrive as a read, or not at all.
    if (method !== 'GET' || hops >= 3) throw new SiteError('refused', `The website's address is now ${next.origin}. Connect it again with that one.`);
    url = next;
  }

  const text = await readBody(res);
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch { /* a web page, not an answer */ }

  if (res.ok) return { data, headers: res.headers, url: url.href, text };

  const said = typeof data?.message === 'string' ? data.message.replace(/<[^>]+>/g, '').slice(0, 200) : null;
  const code = typeof data?.code === 'string' ? data.code : null;
  const more = { code, data: data?.data ?? null };
  if (res.status === 401 || (res.status === 403 && code)) throw new SiteError('auth', said ?? 'The website no longer accepts our key', more);
  if (res.status === 403) throw new SiteError('down', "The website's security blocked us", more);
  if (res.status === 410 || (res.status === 404 && /invalid_id|invalid_post|not_found/.test(code ?? ''))) throw new SiteError('gone', said ?? 'Not on the website any more', more);
  if (res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status)) {
    throw new SiteError('refused', said ?? `The website answered ${res.status}`, more);
  }
  throw new SiteError('down', said ?? `The website answered ${res.status}`, more);
}

export const basicAuth = (user, pass) => {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
};

// A WordPress site's API, or why not. Both WordPress kinds start here.
export async function findWordpress(cfg, address) {
  const tries = [address, new URL(address).origin].filter((a, i, all) => all.indexOf(a) === i);
  let last;
  for (const base of tries) {
    try {
      const { data, url } = await callSite(cfg, `${base}/wp-json/`, { timeout: 20_000 });
      if (Array.isArray(data?.namespaces)) {
        return {
          base: url.replace(/\/wp-json\/?$/, ''),
          name: String(data.name || new URL(url).hostname).slice(0, 120),
          woocommerce: data.namespaces.includes('wc/v3'),
          approveUrl: data.authentication?.['application-passwords']?.endpoints?.authorization ?? null,
        };
      }
    } catch (err) {
      if (!(err instanceof SiteError)) throw err;
      last = err;
    }
  }
  if (last && last.kind === 'down') throw last;
  throw new SiteError(
    'refused',
    "We couldn't find WordPress at that address. If it is a WordPress site, open Settings → Permalinks there, choose “Post name”, save, and try again."
  );
}
