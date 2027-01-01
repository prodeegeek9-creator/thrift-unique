import { require_ } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { kickJobs } from '../lib/jobs.js';
import { refusalIn } from '../lib/limits.js';
import { storeBytes } from '../lib/media.js';
import { GiveUp } from '../lib/giveUp.js';
import { MAX_ROWS, readRow } from '../../shared/importRows.js';

// A spreadsheet of listings.
//
// POST /api/imports { tenant, file, template_id, rows: [{ line, cells }] }
// GET  /api/imports?tenant=…   the latest ones, and how each row went
//
// The dashboard reads the file and matches its columns; the rows come here as
// they were typed, and a job (lib/jobs.js) makes the listings a few at a time,
// fetching each photo into the store's own folder. A row that is complete goes
// live; one with something missing becomes a draft that says what.

const ROLES = ['owner', 'manager', 'staff'];
const ID = /^[0-9a-f-]{36}$/i;
const MAX_BODY = 2_000_000;

export async function handleImports(request, env, path, ctx) {
  if (path !== '/api/imports') return json({ error: 'Not found' }, 404);
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  try {
    if (request.method === 'GET') return await recent(request, cfg);
    if (request.method === 'POST') return await start(request, cfg, env, ctx);
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }
  return json({ error: 'Method not allowed' }, 405);
}

const templateFor = async (cfg, tenantId, id) => {
  const template = await db(cfg).one(
    'listing_templates',
    `id=eq.${id}&or=(tenant_id.is.null,tenant_id.eq.${tenantId})&select=id,version,uses_condition,active`
  );
  if (!template) return null;
  const version = await db(cfg).one('listing_template_versions', `template_id=eq.${id}&version=eq.${template.version}&select=fields`);
  return { ...template, fields: version?.fields ?? [] };
};

async function start(request, cfg, env, ctx) {
  const raw = await request.text();
  let body = {};
  try {
    body = JSON.parse(raw) ?? {};
  } catch { /* refused below */ }
  const member = await requireMember(request, cfg, body.tenant, { roles: ROLES });
  const bad = (error, status = 400) => json({ error }, status);

  if (raw.length > MAX_BODY) return bad('That file is too big. Split it into smaller ones.');
  if (!Array.isArray(body.rows) || !body.rows.length) return bad('There is nothing to import in that file.');
  if (body.rows.length > MAX_ROWS) return bad(`Up to ${MAX_ROWS} items at a time. Split the file and import the rest after.`);
  if (body.template_id != null && !ID.test(body.template_id)) return bad('Pick what kind of items these are.');

  const template = body.template_id ? await templateFor(cfg, member.tenantId, body.template_id) : null;
  if (body.template_id && !template?.active) return bad('That kind of listing is no longer available. Pick another.', 409);

  const running = await db(cfg).one('import_batches', `tenant_id=eq.${member.tenantId}&status=eq.running&select=id`);
  if (running) return bad('Another file is still being imported. Wait for it to finish.', 409);

  const rows = [];
  for (const [i, r] of body.rows.entries()) {
    const read = readRow(r?.cells ?? {}, template);
    if (!read) continue;
    rows.push({ line: Number.isInteger(r.line) && r.line > 0 ? r.line : i + 2, fields: { ...read.fields, problems: read.problems }, photo_urls: read.photos });
  }
  if (!rows.length) return bad('None of the rows has an item name.');

  const id = await db(cfg).rpc('start_import', {
    p_tenant: member.tenantId, p_actor: member.userId, p_file: String(body.file ?? '').slice(0, 200), p_template: template?.id ?? null, p_rows: rows,
  });
  kickJobs(env, ctx);
  return json({ ok: true, id, rows: rows.length });
}

async function recent(request, cfg) {
  const member = await requireMember(request, cfg, new URL(request.url).searchParams.get('tenant'), { roles: ROLES });
  const batches = await db(cfg).select(
    'import_batches',
    `tenant_id=eq.${member.tenantId}&select=id,file_name,status,created_at&order=created_at.desc&limit=3`
  );
  if (!batches.length) return json({ imports: [] });
  const rows = await db(cfg).select(
    'import_rows',
    `batch_id=in.(${batches.map((b) => b.id).join(',')})&select=batch_id,line,status,note,product_id,title:fields->>title&order=line.asc&limit=1000`
  );
  return json({ imports: batches.map((b) => ({ ...b, rows: rows.filter((r) => r.batch_id === b.id).map(({ batch_id, ...r }) => r) })) });
}

// ── THE JOB ──────────────────────────────────────────────────────────────────

// A Worker may only make so many requests in one go, so a run does a few rows
// and leaves the rest to the next.
const ROWS_A_RUN = 12;
const PHOTOS_A_RUN = 12;
const MAX_PHOTO = 8 * 1024 * 1024;

export async function runImport(cfg, job) {
  const batch = await db(cfg).one('import_batches', `id=eq.${job.payload?.batch_id}&tenant_id=eq.${job.tenant_id}&select=id,tenant_id,created_by,status`);
  if (!batch) throw new GiveUp('no such import');
  if (batch.status === 'done') return;

  const [rows, existing] = await Promise.all([
    db(cfg).select('import_rows', `batch_id=eq.${batch.id}&status=eq.queued&select=id,fields,photo_urls&order=line.asc&limit=${ROWS_A_RUN + 1}`),
    db(cfg).select('products', `tenant_id=eq.${batch.tenant_id}&status=in.(active,draft)&select=title,price&limit=1000`),
  ]);
  const same = (a, b) => a.title.toLowerCase() === String(b.title).toLowerCase() && Number(a.price) === Number(b.price);

  let photos = 0;
  let n = 0;
  for (const row of rows.slice(0, ROWS_A_RUN)) {
    if (n && photos + row.photo_urls.length > PHOTOS_A_RUN) break;
    n += 1;
    photos += row.photo_urls.length;
    const { problems = [], ...fields } = row.fields;
    const finish = (p_fields, p_note) => db(cfg).rpc('finish_import_row', { p_row: row.id, p_fields, p_actor: batch.created_by, p_note });
    if (existing.some((p) => same(fields, p))) {
      await finish(null, 'Skipped: you already have an item with this name and price.');
      continue;
    }
    existing.push(fields);

    const images = (await Promise.all(row.photo_urls.map((url) => fetchPhoto(cfg, batch.tenant_id, url)))).filter(Boolean);
    const notes = [...problems];
    if (images.length < row.photo_urls.length) {
      notes.push(images.length ? 'One of the photo links did not open.' : 'The photo link did not open a photo. Add one.');
    }
    // A missing photo among several is worth saying, and no reason to hold it back.
    const ready = !problems.length && images.length > 0;
    try {
      await finish({ ...fields, images, status: ready ? 'active' : 'draft' }, notes.join(' ') || null);
    } catch (err) {
      const refused = refusalIn(err);
      if (!refused) throw err;
      await finish({ ...fields, images, status: 'draft' }, refused.message);
    }
  }

  if (rows.length > n) {
    await db(cfg).rpc('enqueue_job', {
      p_kind: 'import.run', p_tenant: batch.tenant_id, p_payload: { batch_id: batch.id }, p_dedupe: `import:${batch.id}:${job.id}`,
    });
    return;
  }
  await db(cfg).update('import_batches', `id=eq.${batch.id}`, { status: 'done', finished_at: new Date().toISOString() }, { returning: false });
}

// From wherever the seller keeps it. Never with any of our keys, unlike a file
// out of WAHA (lib/media.js).
async function fetchPhoto(cfg, tenantId, url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { Accept: 'image/*' } });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!res.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(type)) return null;
    if (Number(res.headers.get('content-length') ?? 0) > MAX_PHOTO) return null;
    return await storeBytes(cfg, tenantId, new Uint8Array(await res.arrayBuffer()), type);
  } catch (err) {
    console.warn('import photo:', err?.message ?? err);
    return null;
  }
}
