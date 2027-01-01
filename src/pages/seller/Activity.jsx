import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import EmptyState, { LoadingRows } from '../../components/ui/EmptyState.jsx';
import { useTenant } from '../../lib/TenantContext.jsx';
import { useAuth } from '../../lib/AuthContext.jsx';
import { actionLabel, changeLines, fetchActivity } from '../../lib/activity.js';
import { fetchStaff } from '../../lib/staff.js';
import { keys } from '../../lib/queryKeys.js';
import { dateTime } from '../../lib/time.js';

// Who changed what in the store. For the owner and managers.
export default function Activity() {
  const { tenant } = useTenant();
  const { user } = useAuth();
  const tenantId = tenant?.id;

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: keys.activity(tenantId),
    queryFn: ({ pageParam }) => fetchActivity(tenantId, pageParam),
    initialPageParam: null,
    getNextPageParam: (last) => last.next,
    enabled: Boolean(tenantId),
  });
  const { data: staff } = useQuery({
    queryKey: keys.staff(tenantId),
    queryFn: () => fetchStaff(tenantId),
    enabled: Boolean(tenantId),
  });

  const rows = data?.pages.flatMap((p) => p.rows) ?? [];
  const who = (row) => {
    if (row.actor && row.actor === user?.id) return 'You';
    if (row.source === 'whatsapp') return 'On WhatsApp';
    const person = staff?.find((s) => s.user_id === row.actor);
    if (person) return person.display_name || person.email;
    return row.actor ? 'Somebody no longer on the team' : 'Vendwyze';
  };

  return (
    <>
      <PageHeader title="Activity" subtitle="Changes to your listings, team and store, newest first." />
      {isLoading ? (
        <LoadingRows rows={6} />
      ) : isError ? (
        <p className="card p-4 text-sm text-red">This didn't load. Check your connection and open the page again.</p>
      ) : !rows.length ? (
        <EmptyState icon="activity" title="Nothing yet" body="When somebody adds, changes or sells an item, it shows here." />
      ) : (
        <>
          <ol className="card divide-y divide-line">
            {rows.map((row) => (
              <li key={row.id} className="px-4 py-3">
                <p className="break-words text-sm text-ink">
                  {actionLabel(row.action)} <span className="font-medium">{row.subject}</span>
                </p>
                {changeLines(row).map((line) => (
                  <p key={line} className="break-words text-xs text-text">
                    {line}
                  </p>
                ))}
                <p className="mt-0.5 text-[11px] text-muted">
                  {who(row)} · {dateTime(row.created_at)}
                </p>
              </li>
            ))}
          </ol>
          {hasNextPage ? (
            <button
              type="button"
              disabled={isFetchingNextPage}
              onClick={() => fetchNextPage()}
              className="mt-3 w-full rounded-pill border border-line py-2 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
            >
              {isFetchingNextPage ? 'Loading…' : 'Show older'}
            </button>
          ) : null}
        </>
      )}
    </>
  );
}
