import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { guessColumns, parseCsv, readPrice, readRow } from '../../shared/importRows.js';
import { runImport } from '../routes/imports.js';
import { config } from '../lib/env.js';
import { env, installFetch, makeFakeSupabase } from './fake-supabase.mjs';

const STORE = '11111111-1111-4111-8111-111111111111';
const BATCH = '55555555-5555-4555-8555-555555555555';
const TOKENS = { owner: { id: 'u1', email: 'a@b.test' }, stranger: { id: 'u2', email: 'c@d.test' } };
const WITH_CONDITION = { id: 'x', version: 1, uses_condition: true, fields: [] };

test('a file is read whatever it was saved with', () => {
  assert.deepEqual(parseCsv('\uFEFFName,Price\r\n"Bag, ""big""",5k\r\n"two\nlines",3'), [['Name', 'Price'], ['Bag, "big"', '5k'], ['two\nlines', '3']]);
  assert.deepEqual(parseCsv('Name;Price\nBag;5,000\n'), [['Name', 'Price'], ['Bag', '5,000']]);
});

test('columns are guessed from their headings, each once', () => {
  assert.deepEqual(guessColumns(['Product Name', 'Price (NGN)', 'QTY', 'Make', 'Title', 'Supplier'], [{ key: 'make', label: 'Make' }]), ['title', 'price', 'quantity', 'field:make', null, null]);
});

test('prices are read as people write them', () => {
  assert.deepEqual(['₦35,000', '35k', '1.5m', 'NGN 200.50', 'ask', '0', '-5'].map(readPrice), [35000, 35000, 1500000, 200.5, null, null, null]);
});

test('a row says what is wrong with it, and one with no name is not a row', () => {
  assert.equal(readRow({ price: '5k' }), null);
  const ok = readRow({ title: 'Bag', price: '5k', condition: 'Brand New', quantity: '3', photos: 'https://x.test/a.jpg, https://x.test/b.jpg' }, WITH_CONDITION);
  assert.deepEqual([ok.problems, ok.photos.length, ok.fields.condition, ok.fields.quantity_available], [[], 2, 'brand_new', 3]);
  const bad = readRow({ title: 'Bag', price: 'call me', photos: 'http://x.test/a.jpg' }, WITH_CONDITION);
  assert.equal(bad.problems.length, 3);
  assert.equal(bad.fields.price, 0);
});

function setup({ rows = [], photos = {}, seed = {}, rpcs = {} } = {}) {
  const supabase = makeFakeSupabase({
    tenant_members: [{ tenant_id: STORE, user_id: 'u1', role: 'owner' }],
    import_batches: rows.length ? [{ id: BATCH, tenant_id: STORE, created_by: 'u1', status: 'running' }] : [],
    import_rows: rows.map((r, i) => ({ id: i + 1, batch_id: BATCH, tenant_id: STORE, line: i + 2, status: 'queued', photo_urls: [], ...r })),
    ...seed,
  }, {
    rpcs: {
      finish_import_row(a, tables) {
        const row = tables.import_rows.find((r) => r.id === a.p_row);
        Object.assign(row, { status: !a.p_fields ? 'failed' : a.p_fields.status === 'active' ? 'live' : 'draft', note: a.p_note, saved: a.p_fields });
        return null;
      },
      ...rpcs,
    },
  });
  const undo = installFetch({ supabase, tokens: TOKENS });
  const inner = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://pics.test/')) return inner(url, init);
    asked.push({ url, init });
    return photos[url] ?? new Response('<html>', { headers: { 'content-type': 'text/html' } });
  };
  return { supabase, asked, e: env({ WAHA_URL: 'https://waha.test', WAHA_API_KEY: 'secret' }), restore: undo };
}
const fields = (over) => ({ title: 'Bag', price: 5000, condition: 'good', problems: [], attributes: {}, ...over });
const jpeg = () => new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/jpeg' } });

test('complete rows go live, unfinished ones become drafts that say why, repeats are skipped', async () => {
  const t = setup({
    rows: [
      { fields: fields({ title: 'A' }), photo_urls: ['https://pics.test/api/files/a.jpg'] },
      { fields: fields({ title: 'B' }), photo_urls: ['https://pics.test/page'] },
      { fields: fields({ title: 'C', price: 0, problems: ['Add the price.', 'Add a photo.'] }) },
      { fields: fields({ title: 'd' }) },
      { fields: fields({ title: 'A' }) },
    ],
    photos: { 'https://pics.test/api/files/a.jpg': jpeg() },
    seed: { products: [{ id: 'p', tenant_id: STORE, title: 'D', price: '5000.00', status: 'active' }] },
  });
  try {
    await runImport(config(t.e), { id: 'j1', tenant_id: STORE, payload: { batch_id: BATCH } });
    const { import_rows: rows, import_batches: [batch] } = t.supabase.tables;
    assert.deepEqual(rows.map((r) => r.status), ['live', 'draft', 'draft', 'failed', 'failed']);
    assert.match(rows[1].note, /did not open a photo/);
    assert.equal(rows[2].note, 'Add the price. Add a photo.');
    assert.match(rows[3].note, /already have/);
    assert.match(rows[0].saved.images[0], new RegExp(`^${STORE}/`));
    assert.equal(rows[0].saved.problems, undefined);
    assert.equal(batch.status, 'done');
    // A link that looks like one of WAHA's files still goes where it says, without our key.
    assert.equal(t.asked[0].init.headers['X-Api-Key'], undefined);
  } finally {
    t.restore();
  }
});

test('a long file is done a few rows at a time', async () => {
  const again = [];
  const t = setup({
    rows: Array.from({ length: 20 }, (_, i) => ({ fields: fields({ title: `Item ${i}`, problems: ['Add a photo.'] }) })),
    rpcs: { enqueue_job: (a) => (again.push(a), 'job') },
  });
  try {
    await runImport(config(t.e), { id: 'j1', tenant_id: STORE, payload: { batch_id: BATCH } });
    assert.equal(t.supabase.tables.import_rows.filter((r) => r.status === 'queued').length, 8);
    assert.equal(again[0].p_kind, 'import.run');
    assert.equal(t.supabase.tables.import_batches[0].status, 'running');
  } finally {
    t.restore();
  }
});

test('over the plan, a row is kept as a draft', async () => {
  const t = setup({
    rows: [{ fields: fields(), photo_urls: ['https://pics.test/a.jpg'] }],
    photos: { 'https://pics.test/a.jpg': jpeg() },
    rpcs: {
      finish_import_row(a, tables) {
        if (a.p_fields.status === 'active') return new Response(JSON.stringify({ hint: 'limit_reached', message: 'Your plan allows 10.' }), { status: 400 });
        tables.import_rows[0].status = 'draft';
        tables.import_rows[0].note = a.p_note;
        return null;
      },
    },
  });
  try {
    await runImport(config(t.e), { id: 'j1', tenant_id: STORE, payload: { batch_id: BATCH } });
    assert.deepEqual([t.supabase.tables.import_rows[0].status, t.supabase.tables.import_rows[0].note], ['draft', 'Your plan allows 10.']);
  } finally {
    t.restore();
  }
});

test('only the store can import into the store, and the rows are read again here', async () => {
  let started = null;
  const t = setup({ rpcs: { start_import: (a) => ((started = a), BATCH) } });
  const post = (token, body) =>
    worker.fetch(new Request('https://v.test/api/imports', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), t.e, {});
  const rows = [{ line: 2, cells: { title: 'Bag', price: '5k', status: 'sold' } }, { line: 3, cells: { price: '5k' } }];
  try {
    assert.equal((await post('stranger', { tenant: STORE, rows })).status, 403);
    assert.equal(started, null);
    const res = await post('owner', { tenant: STORE, file: 'x.csv', rows });
    assert.deepEqual(await res.json(), { ok: true, id: BATCH, rows: 1 });
    assert.equal(started.p_rows[0].fields.status, undefined);
    assert.equal(started.p_rows[0].line, 2);
  } finally {
    t.restore();
  }
});
