// Encrypting what a store's website is signed in to with, before it is stored.
//
// The database holds only the sealed text: a copy of it, or a mistaken policy,
// gives nobody a way into a store's website. The key is made from
// CONNECTIONS_KEY if it is set, else from TOKEN_SECRET, so there is nothing new
// to configure. Changing whichever is used means every website has to be
// connected again.
//
// `about` is mixed in and has to match when opening: text sealed for one
// connection is no use pasted into another store's row.

const enc = new TextEncoder();
const VERSION = 'v1';

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyFor(cfg) {
  const secret = cfg.connectionsKey || cfg.tokenSecret;
  if (!secret) throw new Error('no key to encrypt with');
  const raw = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('vendwyze'), info: enc.encode('connections') },
    raw,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function seal(cfg, value, about) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = enc.encode(JSON.stringify(value));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(about) }, await keyFor(cfg), text);
  return `${VERSION}.${b64(iv)}.${b64(sealed)}`;
}

// null for anything that doesn't open: another key, another row, tampering.
export async function unseal(cfg, sealed, about) {
  const [version, iv, text] = String(sealed ?? '').split('.');
  if (version !== VERSION || !iv || !text) return null;
  try {
    const open = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(about) },
      await keyFor(cfg),
      unb64(text)
    );
    return JSON.parse(new TextDecoder().decode(open));
  } catch {
    return null;
  }
}
