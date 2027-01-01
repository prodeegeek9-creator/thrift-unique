import { useQuery } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import Icon from '../../components/ui/Icon.jsx';
import { useTenant } from '../../lib/TenantContext.jsx';
import { formatNaira } from '../../lib/money.js';
import { fetchEntitlements, fetchUsage, planFeatures, ALWAYS_INCLUDED } from '../../lib/billing.js';
import { keys } from '../../lib/queryKeys.js';
import PlanFeeCard from '../../components/PlanFeeCard.jsx';
import PlanPicker from '../../components/PlanPicker.jsx';

export default function Billing() {
  const { tenant, role } = useTenant();
  const tenantId = tenant?.id;

  const { data: usage } = useQuery({
    queryKey: keys.usage(tenantId),
    queryFn: () => fetchUsage(tenantId),
    enabled: Boolean(tenantId),
  });

  // What else each plan adds is on the plan cards below (PlanPicker).
  const included = planFeatures(tenant);

  const { data: entitled } = useQuery({
    queryKey: keys.entitlements(tenantId),
    queryFn: () => fetchEntitlements(tenantId),
    enabled: Boolean(tenantId),
  });
  // Only what is counted today, and only where there is a limit.
  const limits = (entitled?.limits ?? []).filter((l) => l.status === 'live' && l.allowance != null);

  return (
    <>
      <PageHeader title="Billing & Plan" subtitle="Your plan, your usage, and what else is available." />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <div className="rounded-card bg-sidebar p-5 text-white">
            <p className="text-[11px] uppercase tracking-wider text-white/50">Your plan</p>
            <h2 className="mt-1 font-display text-2xl font-semibold text-white">
              {tenant?.plan_name}
            </h2>
            {/* Commission is per tenant, not per tier — the Business tier is
                explicitly negotiable, so this is their rate. */}
            <p className="mt-1 text-sm text-white/70">
              {Number(tenant?.commission_pct) > 0
                ? `${tenant.commission_pct}% commission per sale`
                : 'No commission on sales'}
            </p>
          </div>

          <div className="card p-4">
            <h2 className="mb-3 text-sm font-semibold text-ink">This month</h2>
            <div className="grid grid-cols-3 gap-3">
              <Usage label="Listings" value={usage?.listings} />
              <Usage label="Orders" value={usage?.orders} />
              <Usage label="Social posts" value={usage?.socialPosts} />
            </div>
          </div>

          {limits.length ? (
            <div className="card p-4">
              <h2 className="mb-3 text-sm font-semibold text-ink">What your plan has room for</h2>
              <ul className="space-y-3">
                {limits.map((l) => (
                  <Limit key={l.meter} limit={l} />
                ))}
              </ul>
            </div>
          ) : null}

          {entitled?.addons?.length ? (
            <div className="card p-4">
              <h2 className="mb-3 text-sm font-semibold text-ink">Your add-ons</h2>
              <ul className="space-y-2 text-[13px] text-text">
                {entitled.addons.map((a) => (
                  <li key={a.id} className="flex justify-between gap-3">
                    <span>
                      {a.name}
                      {a.quantity > 1 ? ` × ${a.quantity}` : ''}
                    </span>
                    {a.price != null ? (
                      <span className="text-muted">
                        {Number(a.price) ? `${formatNaira(a.price * a.quantity)} a month` : 'Free'}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="card p-4">
            <div>
              <h2 className="mb-3 text-sm font-semibold text-ink">Your features</h2>
              <ul className="space-y-2">
                {ALWAYS_INCLUDED.map((label) => (
                  <Feature key={label} label={label} on />
                ))}
                {included.map((f) => (
                  <Feature key={f.key} label={f.status === 'soon' ? `${f.name} (coming soon)` : f.name} on />
                ))}
              </ul>
            </div>

          </div>
        </div>

        <div className="space-y-4">
        <PlanFeeCard tenantId={tenantId} role={role} />

        </div>
      </div>

      {role === 'owner' || role === 'manager' ? (
        <div className="mt-6">
          <PlanPicker tenantId={tenantId} />
        </div>
      ) : null}
    </>
  );
}

function Limit({ limit }) {
  const room = limit.allowance + (limit.topup ?? 0);
  const full = limit.used >= room;
  return (
    <li>
      <div className="flex justify-between text-[13px]">
        <span className="text-text">{limit.name}</span>
        <span className={full ? 'font-semibold text-amber' : 'text-muted'}>
          {limit.used} of {room}
        </span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div
          className={`h-full rounded-full ${full ? 'bg-amber' : 'bg-green'}`}
          style={{ width: `${room ? Math.min(100, (limit.used / room) * 100) : 100}%` }}
        />
      </div>
    </li>
  );
}

function Usage({ label, value }) {
  return (
    <div className="rounded-lg bg-surface-2 p-3 text-center">
      <p className="font-display text-xl font-semibold text-ink">{value ?? '—'}</p>
      <p className="mt-0.5 text-[11px] text-muted">{label}</p>
    </div>
  );
}

function Feature({ label, on = false }) {
  return (
    <li className={`flex items-center gap-2 text-[13px] ${on ? 'text-text' : 'text-muted'}`}>
      <span
        className={`grid h-4 w-4 shrink-0 place-items-center rounded-full ${
          on ? 'bg-green text-white' : 'bg-surface-2 text-muted'
        }`}
      >
        <Icon name={on ? 'check' : 'lock'} className="h-2.5 w-2.5" />
      </span>
      {label}
    </li>
  );
}
