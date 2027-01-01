import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { useToast } from '../../lib/ToastContext.jsx';
import { fetchJobs, retryJob } from '../../lib/admin.js';
import { dateTime } from '../../lib/time.js';

// Work that happens after something is saved (worker/lib/jobs.js). Each is
// tried a few times by itself; what still fails waits here for somebody.
const KINDS = { 'status.post': 'Post a listing to WhatsApp Status', 'import.run': 'Import a file of listings', 'site.import': "Bring in a website's products" };

export default function AdminJobs({ operator }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading, error } = useQuery({ queryKey: ['admin', 'jobs'], queryFn: fetchJobs });
  const retry = useMutation({
    mutationFn: retryJob,
    onSuccess: () => toast('It will be tried again within a minute.', 'success'),
    onError: (e) => toast(e.message, 'error'),
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'jobs'] }),
  });

  if (isLoading) return <LoadingRows rows={4} />;
  if (error) return <p className="card p-4 text-sm text-red">{error.message}</p>;

  return (
    <>
      <PageHeader title="Background jobs" subtitle="What Vendwyze does after something is saved." />
      <List title="Failed" empty="Nothing has failed." jobs={data.failed}>
        {(job) =>
          operator?.level === 'owner' ? (
            <button
              type="button"
              disabled={retry.isPending}
              onClick={() => retry.mutate(job.id)}
              className="shrink-0 rounded-pill border border-line px-3 py-1.5 text-xs font-semibold text-ink hover:bg-surface-2 disabled:opacity-50"
            >
              Try again
            </button>
          ) : null
        }
      </List>
      <List title="Waiting" empty="Nothing is waiting." jobs={data.waiting}>
        {(job) => <span className="shrink-0 text-[11px] text-muted">{job.status === 'running' ? 'Running' : `Due ${dateTime(job.run_at)}`}</span>}
      </List>
    </>
  );
}

function List({ title, empty, jobs, children }) {
  return (
    <section className="card mb-4">
      <h2 className="border-b border-line px-4 py-3 text-sm font-semibold text-ink">
        {title} ({jobs.length})
      </h2>
      {jobs.length ? (
        <ul className="divide-y divide-line">
          {jobs.map((j) => (
            <li key={j.id} className="flex items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 text-sm text-ink">
                {KINDS[j.kind] ?? j.kind}
                <p className="text-xs text-muted">
                  {[j.tenant_name, dateTime(j.created_at), `tried ${j.attempts} of ${j.max_attempts}`].filter(Boolean).join(' · ')}
                </p>
                {j.last_error ? <p className="mt-0.5 break-words text-xs text-red">{j.last_error}</p> : null}
              </div>
              {children(j)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-3 text-sm text-muted">{empty}</p>
      )}
    </section>
  );
}
