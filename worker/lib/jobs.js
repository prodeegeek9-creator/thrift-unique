import { require_, originOf } from './env.js';
import { db } from './supabase.js';
import { postStatusJob } from '../routes/waha.js';
import { sendStockAlerts } from '../routes/stockAlerts.js';
import { runImport } from '../routes/imports.js';
import { runSiteImport } from './siteImport.js';
import { GiveUp } from './giveUp.js';

// Work that happens after a save, kept in the jobs table (migration 0056).
//
// A job is recorded in the same transaction as the thing that needs it, so a
// Worker dying in between loses nothing. It is run straight after the request
// (kickJobs) and by the every-minute cron, which also picks up retries and
// anything whose runner died. Two runners never get the same job.
//
// To add a kind: write `async (cfg, job) => …` and list it here. It may be run
// more than once for the same job, so it has to check what was already done.
// Throwing tries again later; throwing GiveUp doesn't.
const HANDLERS = {
  'status.post': postStatusJob,
  'import.run': runImport,
  'site.import': runSiteImport,
  'stock.alert': sendStockAlerts,
};

const BATCH = 5;
const KEEP_DONE_DAYS = 14;

export async function runJobs(env, { handlers = HANDLERS, limit = BATCH } = {}) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  cfg.publicOrigin ??= originOf(null, cfg);

  const jobs = await db(cfg).rpc('claim_jobs', { p_limit: limit });
  const out = { done: 0, retried: 0, failed: 0 };
  for (const job of jobs ?? []) {
    let error = null;
    let retry = true;
    try {
      const run = handlers[job.kind];
      if (!run) throw new GiveUp(`nothing handles ${job.kind}`);
      await run(cfg, job);
    } catch (err) {
      error = String(err?.message ?? err) || 'failed';
      retry = !(err instanceof GiveUp);
      console.error(`job ${job.kind} ${job.id}, try ${job.attempts}:`, error);
    }
    const status = await db(cfg).rpc('finish_job', { p_id: job.id, p_attempt: job.attempts, p_error: error, p_retry: retry });
    if (status === 'done') out.done += 1;
    else if (status === 'queued') out.retried += 1;
    else if (status === 'failed') out.failed += 1;
  }
  return out;
}

// Runs what was just recorded without making the person wait for it. If this
// doesn't get there, the cron does within the minute.
export function kickJobs(env, ctx) {
  ctx?.waitUntil?.(runJobs(env).catch((err) => console.error('jobs:', err?.message ?? err)));
}

// Finished jobs are kept a fortnight, to answer "did it go out?". Failed ones
// stay until somebody deals with them.
export async function forgetOldJobs(env, now = new Date()) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');
  const before = new Date(now.getTime() - KEEP_DONE_DAYS * 86_400_000).toISOString();
  await db(cfg).del('jobs', `status=eq.done&finished_at=lt.${before}`);
}
