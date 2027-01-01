import { parsePrice } from './bot.js';
import { findOption } from './options.js';

// "Mark the iPhone 15 Pro as sold", read without any AI.
//
// Works for every store, costs nothing, and answers at once. What these
// patterns can't read, or a name they can't place, goes on to the AI where the
// store has it (routes/aiBot.js). Pure, like lib/bot.js: what comes out is the
// same { action, items, price, quantity, option } the AI gives, and the seller
// is asked YES or NO either way (commandTurn in lib/aiListing.js).

const MAX_WORDS = 24;
const squash = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const PRICE = String.raw`((?:₦|ngn|naira)?\s*\d[\d,]*(?:\.\d+)?\s*(?:k|m|thousand|million)?\s*(?:naira|ngn)?)`;
const re = (source) => new RegExp(`^${source}$`, 'i');

// Each pattern → the readings it allows. `phrase` still has to be found in
// the store's own listings.
const COMMANDS = [
  [re(String.raw`(?:mark|set) (.+?) (?:as |to )?sold(?: out)?`), (m) => sold(m[1])],
  [re(String.raw`(?:i |we )?(?:have |just |'ve )*sold (.+)`), (m) => sold(m[1])],
  [re(String.raw`(.+?) (?:is |are |has |have |don |was )?(?:been |now |just )?sold(?: out)?`), (m) => sold(m[1])],
  [re(String.raw`(?:mark|set) (.+?) (?:as )?(?:unavailable|not available|off sale)`), (m) => [{ action: 'remove', phrase: m[1] }]],
  [re(String.raw`(?:mark|set) (.+?) (?:as )?(?:available|on sale)(?: again)?`), (m) => [{ action: 'back', phrase: m[1] }]],
  [re(String.raw`(.+?) (?:is |are )?(?:no longer|not) (?:available|for sale)(?: again| anymore| any more)?`), (m) => [{ action: 'remove', phrase: m[1] }]],
  [re(String.raw`(?:remove|take down|archive|unlist|hide|delete) (.+?)(?: (?:from|off) (?:my |the )?(?:store|shop|page|store page))?`), (m) => [{ action: 'remove', phrase: m[1] }]],
  [re(String.raw`take (.+?) (?:down|off)(?: (?:sale|my store|the store|my page|my store page))?`), (m) => [{ action: 'remove', phrase: m[1] }]],
  [re(String.raw`(?:put|bring) (.+?) back(?: (?:up|on|on sale|on my store|in stock|on my page))?`), (m) => [{ action: 'back', phrase: m[1] }]],
  [re(String.raw`(?:put|bring) back (.+)`), (m) => [{ action: 'back', phrase: m[1] }]],
  [re(String.raw`(?:relist|unarchive) (.+)`), (m) => [{ action: 'back', phrase: m[1] }]],
  [re(String.raw`(?:please )?(?:change|set|update|make|reduce|increase|drop|raise) (?:the )?price (?:of|for|on) (.+?) (?:to|as|=) ${PRICE}`), (m) => price(m[1], m[2])],
  [re(String.raw`(?:change|set|update|reduce|increase|drop|raise) (.+?)(?:'s)? price (?:to|as|=) ${PRICE}`), (m) => price(m[1], m[2])],
  [re(String.raw`(?:change|set|update) (?:the )?price (?:of|for|on) (.+)`), (m) => price(m[1])],
  // The whole of it is tried as a name first: "price iphone 15".
  [re(String.raw`price (?:of |for )?(.+?) (?:to |is |= ?)?${PRICE}`), (m) => [...price(`${m[1]} ${m[2]}`), ...price(m[1], m[2])]],
  [re(String.raw`(.+?) (?:is now|now|is) ${PRICE}`), (m) => (/[₦km]|naira|ngn|,|\d{4}/i.test(m[2]) ? price(m[1], m[2]) : [])],
  [re(String.raw`(?:change|set|update) (?:the )?(?:stock|quantity|number) (?:of|for) (.+?) to (\d{1,4})`), (m) => count(m[1], m[2])],
  [re(String.raw`(?:i |we )?(?:now )?have (?:only )?(\d{1,4}) (.+?) (?:left|remaining|in stock)`), (m) => count(m[2], m[1])],
  [re(String.raw`(.+?) (?:is )?(?:remaining|remain|has|have) (?:only )?(\d{1,4})(?: left| in stock)?`), (m) => count(m[1], m[2])],
  [re(String.raw`(?:add|restock) (\d{1,4}) (?:more )?(?:of |to |units of |pieces of )?(.+?)(?: (?:to|in) (?:my )?stock)?`), (m) => [{ action: 'add', phrase: m[2], quantity: Number(m[1]) }]],
  [re(String.raw`restock (.+?) (?:with |by )?(\d{1,4})`), (m) => [{ action: 'add', phrase: `${m[1]} ${m[2]}` }, { action: 'add', phrase: m[1], quantity: Number(m[2]) }]],
  [re(String.raw`restock (.+)`), (m) => [{ action: 'add', phrase: m[1] }]],
  [re(String.raw`(?:how many|how much) (.+?)(?: (?:do|did) (?:i|we)(?: (?:currently|still|now))* have.*| (?:are|is) (?:left|remaining|available|in stock).*| (?:left|remain|remaining|in stock))`), (m) => ask(m[1])],
  [re(String.raw`(?:my |check |show )?(?:stock|inventory)(?: list)?`), () => [{ question: true, all: true }]],
  [re(String.raw`(?:check )?(?:the )?(?:stock|quantity) (?:of |for )?(.+?) (?:to |= ?)?(\d{1,4})`), (m) => [...ask(`${m[1]} ${m[2]}`), ...count(m[1], m[2])]],
  [re(String.raw`(?:check )?(?:the )?(?:stock|quantity) (?:of |for )?(.+)`), (m) => ask(m[1])],
  [re(String.raw`(?:what is |what's |whats )?(?:the )?price of (.+)`), (m) => ask(m[1])],
];

// "2 black gowns" is two of them, unless that is the name.
function sold(phrase) {
  const m = /^(\d{1,4}) (?:of )?(?:the |my )?(.+)$/i.exec(phrase);
  return [{ action: 'sold', phrase }, ...(m ? [{ action: 'sold', phrase: m[2], quantity: Number(m[1]) }] : [])];
}
const price = (phrase, amount) => [{ action: 'price', phrase, price: amount == null ? null : parsePrice(amount) }];
const count = (phrase, n) => [{ action: 'quantity', phrase, quantity: Number(n) }];
const EVERYTHING = /^(?:(?:of )?(?:my |the )?(?:products?|items?|things?|listings?|goods|pieces?)|stock)(?: (?:in|on|for) .*)?$/i;
const ask = (phrase) => [EVERYTHING.test(phrase) ? { question: true, all: true } : { question: true, phrase }];

// The readings of a message, best first; [] when it isn't about stock.
export function readStockWords(text) {
  const said = squash(text).replace(/^(?:please|pls|abeg|hi|hello)[,!.]? /i, '').replace(/[“”"]/g, '').replace(/[\s.!?]+$/, '');
  if (!said || said.split(' ').length > MAX_WORDS) return [];
  return COMMANDS.flatMap(([pattern, read]) => {
    const m = pattern.exec(said);
    return m ? read(m) : [];
  });
}

const SMALL = new Set(['a', 'an', 'the', 'of', 'for', 'my', 'our', 'one', 'that', 'this', 'in', 'size', 'colour', 'color', 'code', 'item']);
const wordsIn = (text) =>
  String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter((w) => w && !SMALL.has(w)).map((w) => w.replace(/(?<=\p{L}{2})s$/u, ''));

// The listings a phrase names: by code, or by every word of it being in the
// title (or naming one of its options). → [{ product, option }]
export function findItems(phrase, catalog) {
  const said = squash(phrase);
  for (const token of said.split(' ')) {
    const m = /^([a-z0-9]{4,10})(-\d{1,3})?$/i.exec(token.replace(/[().,*]/g, ''));
    const product = m && catalog.find((p) => p.public_code === m[1].toUpperCase());
    if (product) {
      // "JBU4PE 5" isn't a name: the 5 is something else.
      const rest = wordsIn(said.replace(token, '')).filter((w) => !wordsIn(product.title).includes(w)).join(' ');
      const named = rest && !/^\d+$/.test(rest) && findOption(product.options ?? [], rest, { loose: true });
      const option = m[2] ?? (named ? rest : null);
      return rest && !named ? [] : [{ product, option }];
    }
  }
  const words = wordsIn(said);
  if (!words.length) return [];
  const found = [];
  for (const product of catalog) {
    const title = wordsIn(product.title);
    const extra = words.filter((w) => !title.includes(w));
    if (extra.length === words.length) continue;
    const option = extra.length ? (product.options ?? []).find((o) => wordsIn(o.name).join(' ') === extra.join(' ')) : null;
    if (extra.length && !option) continue;
    found.push({ product, option: option ? `-${option.number}` : null, whole: title.length === words.length - extra.length });
  }
  // "iPhone 15 Pro" is that one, not the "iPhone 15 Pro Max" as well.
  const whole = found.filter((f) => f.whole);
  const best = whole.length ? whole : found;
  // What is on sale comes before what was.
  const live = best.filter((f) => (f.product.status ?? 'active') === 'active');
  return (live.length ? live : best).map(({ product, option }) => ({ product, option }));
}

// The first reading that names something the store has.
//   { question: true, items: [codes] }            stockMessage()
//   { action, items, price, quantity, option }    commandTurn()
//   null                                          nothing fits
export function matchStockWords(readings, catalog) {
  for (const { phrase, all, ...reading } of readings) {
    if (all) return { ...reading, items: [] };
    // Putting something back, or adding to it, can only mean what was sold or
    // taken down when nothing on sale has that name.
    let found = findItems(phrase, catalog);
    if (reading.action === 'back') {
      const off = findItems(phrase, catalog.filter((p) => (p.status ?? 'active') !== 'active'));
      if (off.length) found = off;
    }
    if (!found.length) continue;
    return { ...reading, items: found.map((f) => f.product.public_code), option: found.length === 1 ? found[0].option : null };
  }
  return null;
}
