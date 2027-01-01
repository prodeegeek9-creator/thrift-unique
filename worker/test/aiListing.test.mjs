import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { usePlatformNumbers } from '../lib/platformNumbers.js';
import { commandAnswer, commandTurn, draftsFrom, duplicateOf, itemFrom, missingIn, plainAnswer } from '../lib/aiListing.js';
import { env, failure, installFetch, makeFakeSupabase } from './fake-supabase.mjs';

// Listings by AI, from the webhook to the saved product. OpenAI is a fake that
// answers what each test tells it to; what the real one understands isn't
// tested here. bot_inbox's locking is tested in Postgres.

const SECRET = 'platform-secret';
const SELLER = '2348000000001@c.us';
const TENANT = '11111111-1111-4111-8111-111111111111';
const GENERAL = '22222222-2222-4222-8222-222222222222';
const CARS = '33333333-3333-4333-8333-333333333333';
const ENV = {
  WAHA_URL: 'https://waha.test', WAHA_API_KEY: 'k', WAHA_SESSION: 'ut-platform', WAHA_WEBHOOK_SECRET: SECRET, WAHA_TYPING_MS: '0',
  PUBLIC_ORIGIN: 'https://vendwyze.test', OPENAI_API_KEY: 'sk-test', AI_QUIET_MS: '0', MEDIA_RETRY_MS: '0', PAYSTACK_SECRET_KEY: '',
};

const CAR_FIELDS = [
  { key: 'make', label: 'Make', type: 'text', required: true },
  { key: 'fuel', label: 'Fuel', type: 'select', required: true, options: ['Petrol', 'Diesel'] },
  { key: 'papers', label: 'Papers', type: 'image', required: true },
];
const TEMPLATES = [
  { id: GENERAL, name: 'General item', version: 1, uses_condition: true, title_example: 'Brown jacket', active: true, sort_order: 1, fields: [] },
  { id: CARS, name: 'Cars', version: 2, uses_condition: false, active: true, sort_order: 2, fields: CAR_FIELDS },
];

function answer(over = {}) {
  return { intent: 'listing', listings: [], change: { action: 'none', price: null, quantity: null }, items: [], ...over };
}
const entry = (over = {}) => ({
  template: 1, title: null, description: null, price: null, condition: null, quantity: null, negotiable: null, fields: [], photos: [], videos: [], ...over,
});

function setup({ on = true, products = [], answers = [], spoken = [], ai = null, rpcs = {}, tenant = {} } = {}) {
  usePlatformNumbers([]);
  const supabase = makeFakeSupabase({
    tenants: [{ id: TENANT, slug: 'ada', name: 'Ada Stores', status: 'active', billing_status: 'active', store_type: 'brand', tier: 'growth', whatsapp_number: '2348000000001', waha_session: null, ...tenant }],
    tenant_features: [{ tenant_id: TENANT, flag: 'ai_listing', enabled: on }],
    products: products.map((p, i) => ({ id: `44444444-4444-4444-8444-44444444444${i}`, tenant_id: TENANT, status: 'active', quantity_available: 1, created_at: new Date().toISOString(), ...p })),
    listing_templates: TEMPLATES.map(({ fields, ...t }) => ({ tenant_id: null, ...t })),
    listing_template_versions: TEMPLATES.map((t) => ({ template_id: t.id, version: t.version, fields: t.fields })),
  }, { rpcs });
  const sent = [];
  const asked = [];
  const waha = {
    url: ENV.WAHA_URL,
    async handler(input, init = {}) {
      const path = new URL(input).pathname;
      if (path.startsWith('/api/files/')) {
        const type = path.endsWith('.ogg') ? 'audio/ogg; codecs=opus' : path.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': type } });
      }
      if (path === '/api/sendText') sent.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    },
  };
  const vision = {
    async handler(url, init) {
      if (ai) return ai(url, init);
      if (url.endsWith('/audio/transcriptions')) return new Response(JSON.stringify({ text: spoken.shift() ?? '', usage: { type: 'duration', seconds: 12 } }));
      asked.push(JSON.parse(init.body));
      const next = answers.shift();
      assert.ok(next, 'the AI was asked more often than the test expected');
      return new Response(JSON.stringify({ model: 'gpt-6-luna', choices: [{ message: { content: JSON.stringify(next) } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    },
  };
  const restore = installFetch({ supabase, waha, vision });
  let n = 0;
  const post = (body, { file, session = 'ut-platform', id = `m${(n += 1)}` } = {}) =>
    worker.fetch(
      new Request('https://vendwyze.test/api/waha/webhook', {
        method: 'POST',
        headers: { 'X-Thrift-Secret': SECRET },
        body: JSON.stringify({
          event: 'message', session,
          payload: { id, timestamp: 1_800_000_000 + n, from: SELLER, body, hasMedia: Boolean(file), media: file ? { url: `http://localhost:3000/api/files/${file}`, mimetype: file.endsWith('.ogg') ? 'audio/ogg' : file.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' } : undefined },
        }),
      }),
      env(ENV), {}
    );
  return { supabase, sent, asked, post, restore, said: () => sent.at(-1)?.text, state: () => supabase.tables.bot_conversations[0] };
}

const run = (name, options, body) =>
  test(name, async () => {
    const t = setup(options);
    try {
      await body(t);
    } finally {
      t.restore();
    }
  });

run(
  'one voice note and three photos become one draft for approval, and YES posts it',
  {
    spoken: ['This is a brown leather bag, excellent condition, thirty five thousand naira'],
    answers: [answer({ listings: [entry({ title: 'Brown leather bag', category: ' Hand  bags', description: 'A brown leather bag.', price: 35000, condition: 'excellent', photos: [1, 2, 3] })] })],
    // All four at once, as they are when the chat has been quiet.
    rpcs: { claim_bot_turn: (a, tables) => {
      const open = tables.bot_inbox.filter((r) => !r.done_at);
      return open.length < 4 && !tables.products.length && tables.bot_conversations.length === 0 ? [] : open;
    } },
  },
  async (t) => {
    await t.post('', { file: 'a.jpg' });
    await t.post('', { file: 'b.jpg' });
    await t.post('', { file: 'c.jpg' });
    assert.equal(t.sent.length, 0);
    await t.post('', { file: 'd.ogg' });

    assert.equal(t.asked.length, 1);
    assert.equal(t.asked[0].messages[1].content.filter((c) => c.type === 'image_url').length, 3);
    assert.match(t.asked[0].messages[1].content[0].text, /thirty five thousand/);
    assert.equal(t.state().state, 'ai_review');
    assert.match(t.said(), /I heard: "This is a brown/);
    assert.match(t.said(), /\*Brown leather bag\*\n₦35,000 · Excellent\n3 photos/);
    assert.equal(t.supabase.tables.products.length, 0);

    await t.post('Yes');
    assert.equal(t.asked.length, 1, 'YES needs no AI');
    const [p] = t.supabase.tables.products;
    assert.deepEqual([p.title, p.price, p.condition, p.status, p.images.length, p.template_id], ['Brown leather bag', 35000, 'excellent', 'active', 3, GENERAL]);
    assert.equal(p.category, 'Hand bags');
    assert.ok(p.images.every((i) => i.startsWith(`${TENANT}/`)));
    assert.equal(t.state().state, 'idle');
    assert.match(t.sent.find((m) => /is live/.test(m.text)).text, /vendwyze\.test\/p\//);
    assert.equal(t.supabase.tables.ai_usage.length, 2);
    assert.equal(t.supabase.tables.ai_usage.find((u) => u.purpose === 'listing_voice').cost_usd, null);
  }
);

run(
  'what is missing is asked for in one message, and answered without the AI when one thing is left',
  { answers: [answer({ listings: [entry({ title: 'Red gown', price: 99, condition: 'good', photos: [1] })] }), answer({ listings: [entry({ condition: 'good' })] })] },
  async (t) => {
    await t.post('', { file: 'a.jpg' });
    // No words, so the AI's price and condition are guesses and are dropped.
    assert.match(t.said(), /\*Red gown\*/);
    assert.match(t.said(), /• The price/);
    assert.match(t.said(), /• The condition/);
    assert.equal(t.state().state, 'ai_collect');
    await t.post('it is in good shape');
    assert.match(t.said(), /one thing:\n• The price/);
    await t.post('12k');
    assert.equal(t.asked.length, 2);
    assert.match(t.said(), /₦12,000 · Good/);
    await t.post('draft');
    assert.equal(t.supabase.tables.products[0].status, 'draft');
    assert.match(t.said(), /saved as a draft/);
  }
);

run(
  'a retried webhook is answered once',
  { answers: [answer({ listings: [entry({ title: 'Cap', price: 5000, condition: 'good', photos: [1] })] })] },
  async (t) => {
    await t.post('cap 5k good', { file: 'a.jpg', id: 'same' });
    const before = t.sent.length;
    await t.post('cap 5k good', { file: 'a.jpg', id: 'same' });
    assert.equal(t.sent.length, before);
  }
);

run(
  'several items in one go are approved one after the other, and a cancel moves on',
  {
    answers: [answer({ listings: [
      entry({ title: 'Blue shirt', price: 4000, condition: 'good', photos: [1] }),
      entry({ title: 'Black shoes', price: 9000, condition: 'fair', photos: [2] }),
    ] })],
    rpcs: { claim_bot_turn: (a, tables) => {
      const open = tables.bot_inbox.filter((r) => !r.done_at);
      return tables.bot_inbox.length < 2 ? [] : open;
    } },
  },
  async (t) => {
    await t.post('blue shirt 4k good', { file: 'a.jpg' });
    await t.post('black shoes 9k fair', { file: 'b.jpg' });
    assert.match(t.said(), /Blue shirt/);
    assert.match(t.said(), /1 more item after this one/);
    await t.post('cancel');
    assert.match(t.said(), /Black shoes/);
    await t.post('yes');
    assert.deepEqual(t.supabase.tables.products.map((p) => p.title), ['Black shoes']);
  }
);

run(
  'selling one of several asks first, then changes the stock',
  { products: [{ public_code: 'GOWN1', title: 'Red gown', price: 20000, quantity_available: 3 }], answers: [answer({ intent: 'change_item', change: { action: 'sold', price: null, quantity: null }, items: ['GOWN1'] })] },
  async (t) => {
    await t.post('I don sell red gown');
    assert.match(t.said(), /You have 3 of \*Red gown\*.*How many were sold/);
    assert.equal(t.supabase.tables.products[0].quantity_available, 3);
    await t.post('1');
    assert.match(t.said(), /That leaves 2/);
    assert.equal(t.supabase.tables.products[0].quantity_available, 3);
    await t.post('yes');
    assert.equal(t.supabase.tables.products[0].quantity_available, 2);
    assert.equal(t.supabase.tables.products[0].status, 'active');
  }
);

run(
  'stock that moved since the question was asked is not overwritten',
  {
    products: [{ public_code: 'GOWN1', title: 'Red gown', price: 20000 }],
    answers: [answer({ intent: 'change_item', change: { action: 'remove', price: null, quantity: null }, items: ['GOWN1'] })],
    rpcs: { save_listing: () => failure(409, 'PT409', 'changed', 'stock_changed') },
  },
  async (t) => {
    await t.post('take down the red gown');
    await t.post('yes');
    assert.match(t.said(), /has just changed/);
  }
);

run(
  'a stock question is answered from the catalogue, and a made-up code is not',
  { products: [{ public_code: 'GOWN1', title: 'Red gown', price: 20000, quantity_available: 3 }], answers: [answer({ intent: 'stock_question', items: ['GOWN1', 'FAKE9'] })] },
  async (t) => {
    await t.post('how many red gowns remain?');
    assert.equal(t.said(), '• *Red gown* (GOWN1): 3 in stock, ₦20,000');
  }
);

run('menu words need no AI', {}, async (t) => {
  await t.post('hi');
  assert.match(t.said(), /Here's what you can do/);
  await t.post('Hi! I want to list a new item.\nStore: ada');
  assert.match(t.said(), /voice note/);
  assert.equal(t.asked.length, 0);
});

run('when the AI is refused, the questions take over and the console is told', {
  ai: () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-abc123' } }), { status: 401 }),
}, async (t) => {
  await t.post('', { file: 'a.jpg' });
  assert.equal(t.state().state, 'title');
  assert.match(t.said(), /What is the item called/);
  const down = t.supabase.tables.service_health.find((h) => h.key === 'openai');
  assert.equal(down.ok, false);
  assert.doesNotMatch(down.detail, /abc123/);
  // And they finish it: no AI until the next item.
  await t.post('Brown bag');
  await t.post('5k');
  await t.post('3');
  await t.post('yes');
  assert.equal(t.supabase.tables.products[0].title, 'Brown bag');
});

run('the AI failing part way keeps the listing and asks for one thing at a time', {}, async (t) => {
  t.supabase.tables.bot_conversations.push({
    tenant_id: TENANT, chat_id: SELLER, state: 'ai_collect', updated_at: new Date().toISOString(),
    draft: { item: itemFrom(entry({ title: 'Bag' }), TEMPLATES), images: [`${TENANT}/x.jpg`], videos: [], asked: ['price', 'condition'], queue: [] },
  });
  t.restore();
  const again = installFetch({
    supabase: t.supabase,
    waha: { url: ENV.WAHA_URL, handler: async (url, init) => (t.sent.push(JSON.parse(init.body)), new Response('{}')) },
    vision: { handler: () => new Response('no', { status: 500 }) },
  });
  try {
    await t.post('the thing na 5k and e good');
    assert.match(t.said(), /one at a time/);
    await t.post('5k');
    await t.post('good');
    assert.match(t.said(), /₦5,000 · Good/);
  } finally {
    again();
  }
});

run('a store with none left this month is asked the questions instead', {
  rpcs: { tenant_entitlements: () => ({ limits: [{ meter: 'ai_listings', allowance: 5, used: 5, topup: 0 }] }) },
}, async (t) => {
  await t.post('bag 5k', { file: 'a.jpg' });
  assert.match(t.sent[0].text, /used all your AI listings/);
  assert.equal(t.state().state, 'title');
  assert.equal(t.asked.length, 0);
});

run('without the feature, nothing changes', { on: false }, async (t) => {
  await t.post('', { file: 'a.jpg' });
  assert.equal(t.state().state, 'title');
  assert.equal(t.supabase.tables.bot_inbox.length, 0);
});

run('a listing that could not be saved is kept for another try', {
  answers: [answer({ listings: [entry({ title: 'Cap', price: 5000, condition: 'good', photos: [1] })] })],
  rpcs: { save_listing: () => failure(400, 'PT402', 'Your plan allows 10 live listings.', 'limit_reached') },
}, async (t) => {
  await t.post('cap 5k good', { file: 'a.jpg' });
  await t.post('yes');
  assert.match(t.said(), /10 live listings/);
  assert.equal(t.state().state, 'ai_review');
  assert.equal(t.state().draft.item.title, 'Cap');
});

run('a message to a spare number is answered from the spare', {}, async (t) => {
  usePlatformNumbers([{ session: 'ut-platform', label: 'Main', phone: '2348154765611', active: true }, { session: 'ut-spare-1', label: 'Spare', phone: '2348154765612', active: false }]);
  await t.post('hi', { session: 'ut-spare-1' });
  assert.equal(t.sent[0].session, 'ut-spare-1');
  usePlatformNumbers([]);
});

// ── the rules on their own ───────────────────────────────────────────────────

test('answers the template would refuse are left out and asked for', () => {
  const item = itemFrom(entry({ template: 2, title: 'Corolla', price: 5e6, condition: 'good', fields: [
    { key: 'make', values: ['Toyota'] }, { key: 'fuel', values: ['Water'] }, { key: 'invented', values: ['x'] },
  ] }), TEMPLATES);
  assert.deepEqual(item.attributes, { make: 'Toyota' });
  const missing = missingIn({ item, images: ['a'], videos: [] }, TEMPLATES);
  assert.deepEqual(missing.map((m) => [m.key, m.chat]), [['field:fuel', true], ['field:papers', false]]);
  assert.equal(itemFrom(entry({ template: 2, fields: [{ key: 'fuel', values: ['petrol'] }] }), TEMPLATES, item).attributes.fuel, 'Petrol');
});

run(
  "the assistant is told the shop's own categories, so a new item joins one",
  {
    products: [{ id: 'p1', tenant_id: TENANT, title: 'Old bag', status: 'sold', category: 'Bags' }, { id: 'p2', tenant_id: 'someone-else', title: 'X', status: 'active', category: 'Theirs' }],
    answers: [answer({ listings: [entry({ title: 'Bag' })] })],
  },
  async (t) => {
    await t.post('selling a bag');
    const said = t.asked[0].messages[1].content[0].text;
    assert.match(said, /The shop's sections: Bags$/m);
  }
);

test('a change to the listing in progress leaves the rest of it alone', () => {
  const before = itemFrom(entry({ title: 'Bag', description: 'Nice.', price: 5000, condition: 'good', quantity: 2 }), TEMPLATES);
  const after = itemFrom(entry({ template: null, price: 4500 }), TEMPLATES, before);
  assert.deepEqual(after, { ...before, price: 4500 });
});

test('each photo goes to one listing, and the strays are counted', () => {
  const { drafts, left } = draftsFrom(answer({ listings: [entry({ title: 'A', photos: [1, 2] }), entry({ title: 'B', photos: [2, 3, 9] })] }), TEMPLATES, { images: ['p1', 'p2', 'p3', 'p4'] });
  assert.deepEqual(drafts.map((d) => d.images), [['p1', 'p2'], ['p3']]);
  assert.equal(left, 1);
});

test('nearly the same name is a likely duplicate, a different colour is not', () => {
  const catalog = [{ title: 'Brown Leather Bags', public_code: 'A' }];
  assert.equal(duplicateOf('the brown leather bag', catalog)?.public_code, 'A');
  assert.equal(duplicateOf('Black leather bag', catalog), null);
});

test('several matches are chosen by number, and anything else starts afresh', () => {
  const catalog = [{ id: 1, public_code: 'AA11', title: 'Red gown', price: 100, quantity_available: 1 }, { id: 2, public_code: 'BB22', title: 'Red cap', price: 50, quantity_available: 1, held_until: new Date(Date.now() + 60_000).toISOString() }];
  const which = commandTurn({ action: 'price', price: 75, items: ['AA11', 'BB22'] }, catalog);
  assert.match(which.replies[0], /1 \*Red gown\*[^]*2 \*Red cap\*/);
  const one = commandAnswer(which.draft, '2', catalog);
  assert.match(one.replies[0], /from ₦50 to ₦75[^]*paying for it right now/);
  assert.deepEqual(commandAnswer(one.draft, 'yes', catalog).apply.patch, { price: 75 });
  assert.equal(commandAnswer(one.draft, 'how many caps do I have', catalog), null);
  assert.equal(commandAnswer(one.draft, 'no', catalog).apply, undefined);
});

test('a listing that still needs something from the dashboard can not be posted by YES', () => {
  const draft = { item: itemFrom(entry({ template: 2, title: 'Corolla', price: 5e6, fields: [{ key: 'make', values: ['Toyota'] }, { key: 'fuel', values: ['Diesel'] }] }), TEMPLATES), images: ['a'], videos: [] };
  assert.equal(plainAnswer('ai_review', draft, 'yes', TEMPLATES).type, 'show');
  assert.equal(plainAnswer('ai_review', draft, 'draft', TEMPLATES).type, 'save_draft');
});
