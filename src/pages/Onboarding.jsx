import { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BrandLockup } from '../components/ui/BrandMark.jsx';
import Icon from '../components/ui/Icon.jsx';
import LogoLoader from '../components/ui/LogoLoader.jsx';
import { setupDeepLink, botNumberDisplay } from '../lib/whatsapp.js';
import { useAuth, signOut } from '../lib/AuthContext.jsx';
import { useTenant } from '../lib/TenantContext.jsx';
import { fetchSignupStatus, saveSignupDetails } from '../lib/signup.js';
import { formatNaira } from '../lib/money.js';
import DetailsForm from '../components/DetailsForm.jsx';
import { missingDetails, useMyProfile } from '../lib/profile.js';

// Where somebody lands with an account but no store: made on the web
// (Signup.jsx), or a store that hasn't been approved yet.
//
// A store is opened on WhatsApp, from the number it will run on, because
// that's what proves the seller has that number. The button types the
// account's code (VW-…) into the chat, so the bot opens the store for this
// account without asking for an email (worker/routes/signup.js). The store
// itself is filled in here first (StoreStep), so that one message opens it;
// somebody who skips that, or is part way through in the chat, is asked there
// instead. The page
// checks back while it's open, and goes to the dashboard once the store is
// approved.
//
// First, though, who the account belongs to: anybody without a name, phone
// and address on file is asked for them here. That's everybody who signed up
// with Google, which only brings a name (lib/profile.js).
export default function Onboarding() {
  const { user, loading: authLoading } = useAuth();
  const { memberships, loading } = useTenant();

  const signedInWithoutStore = !authLoading && !loading && user && !memberships.length;
  const { data: status, isError } = useQuery({
    queryKey: ['signup', 'me', user?.id],
    queryFn: fetchSignupStatus,
    enabled: Boolean(signedInWithoutStore),
    refetchInterval: 20_000,
  });
  const [inChat, setInChat] = useState(false);
  const [editing, setEditing] = useState(false);
  const { data: profile, isError: profileError } = useMyProfile(user, { enabled: Boolean(signedInWithoutStore) });

  // Approved while the page was open: a full load, so the dashboard reads
  // the new membership.
  useEffect(() => {
    if (status?.hasStore) window.location.assign('/dashboard');
  }, [status?.hasStore]);

  // Only for somebody signed in with no store. Anybody who does have one, or
  // whose stores are still loading, is somewhere else: a sign-in that raced
  // here must not leave a store owner told they have no store.
  if (authLoading || loading) return <LogoLoader fullScreen label="Opening your store" />;
  if (!user) return <Navigate to="/login" replace />;
  if (memberships.length) return <Navigate to="/dashboard" replace />;
  if (!status && !isError) return <LogoLoader fullScreen label="Opening your store" />;
  if (profile === undefined && !profileError) return <LogoLoader fullScreen label="Opening your store" />;

  // A failed read isn't a reason to hold anybody up: the details are asked
  // for again next time.
  if (!profileError && missingDetails(profile).length) {
    return <DetailsStep user={user} profile={profile} />;
  }

  const code = status?.code ?? null;
  const link = setupDeepLink(code);
  const number = botNumberDisplay();
  const waiting = status?.signup?.state === 'waiting_approval';
  const started = status?.signup?.state === 'in_progress';
  const filled = status?.details ?? null;

  if (status?.form && !waiting && !started && !inChat && (!filled || editing)) {
    return (
      <StoreStep
        user={user}
        form={status.form}
        details={filled}
        onSaved={() => setEditing(false)}
        onSkip={() => {
          setInChat(true);
          setEditing(false);
        }}
      />
    );
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg px-4 py-8">
      <div className="card w-full max-w-sm p-6">
        <div className="mb-4 flex justify-center">
          <BrandLockup tone="dark" />
        </div>

        {waiting ? (
          <div className="text-center">
            <h1 className="font-display text-lg font-semibold">Your store is being reviewed</h1>
            <p className="mt-2 text-sm text-muted">
              <span className="font-medium text-ink">{status.signup.business_name ?? 'Your store'}</span> is waiting for
              approval. We'll message you on WhatsApp when it's live, and this page opens your dashboard by itself.
            </p>
          </div>
        ) : (
          <>
            <h1 className="text-center font-display text-lg font-semibold">
              {started ? 'Carry on in WhatsApp' : filled ? 'Last step: one WhatsApp message' : 'Set up your store on WhatsApp'}
            </h1>
            <p className="mt-2 text-center text-sm text-muted">
              {started
                ? "You've started setting up your store. Answer the rest of the questions in the chat."
                : filled
                  ? `Send it from the number ${filled.business_name} will use. That's how we know the number is yours.`
                  : 'Your store runs on WhatsApp, so it starts there, from the number your store will use.'}
            </p>

            {!started ? (
              <ol className="mt-4 space-y-2 text-sm text-text">
                {[
                  'Tap the button below. WhatsApp opens with a message ready: send it.',
                  ...(filled ? [] : ['Answer a few questions: your business name, what you sell, your plan.']),
                  "We review your store and message you when it's live. It shows up here.",
                ].map((step, i) => (
                  <li key={step} className="flex gap-2.5">
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-green-lt text-[11px] font-semibold text-green">
                      {i + 1}
                    </span>
                    {step}
                  </li>
                ))}
              </ol>
            ) : null}

            {link ? (
              <a
                href={link}
                className="mt-5 flex items-center justify-center gap-2 rounded-pill bg-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90"
              >
                <Icon name="whatsapp" className="h-4 w-4" />
                {started ? 'Back to WhatsApp' : 'Open WhatsApp'}
              </a>
            ) : null}

            {filled && !started ? (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="mt-3 w-full text-center text-xs font-semibold text-green"
              >
                Change what you filled in
              </button>
            ) : null}

            {/* For somebody reading this on a computer: the message to send
                from the phone the store will use. */}
            {code && number ? (
              <p className="mt-3 text-center text-xs text-muted">
                On a computer? From your store's phone, send{' '}
                <span className="whitespace-nowrap font-mono font-semibold text-ink">{code}</span> to{' '}
                <span className="whitespace-nowrap font-medium text-ink">{number}</span> on WhatsApp.
              </p>
            ) : null}
          </>
        )}

        <p className="mt-6 text-center text-[11px] text-muted">
          Signed in as {user.email}.{' '}
          <button type="button" onClick={signOut} className="font-medium text-green hover:underline">
            Sign out
          </button>
        </p>
      </div>
    </div>
  );
}

// Name, phone and address, for an account that doesn't have them yet. Saving
// updates the profile the page reads, which moves it on to the WhatsApp step.
function DetailsStep({ user, profile }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg px-4 py-8">
      <div className="card w-full max-w-sm space-y-4 p-6">
        <div className="flex justify-center">
          <BrandLockup tone="dark" />
        </div>
        <div>
          <h1 className="font-display text-lg font-semibold">A little about you</h1>
          <p className="mt-1 text-sm text-muted">
            Before your store: who we're opening it for, and how to reach you.
          </p>
        </div>

        <DetailsForm user={user} profile={profile} submitLabel="Continue" />

        <p className="text-center text-[11px] text-muted">
          Signed in as {user.email}.{' '}
          <button type="button" onClick={signOut} className="font-medium text-green hover:underline">
            Sign out
          </button>
        </p>
      </div>
    </div>
  );
}

const INPUT = 'w-full rounded-lg border border-line bg-surface px-3 py-2 text-base outline-none focus:border-green/40 sm:text-sm';

// The store: its name, what it sells, the plan, and that plan's terms. Two
// short pages rather than one long one, for a phone.
function StoreStep({ user, form, details, onSaved, onSkip }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [store, setStore] = useState({
    business_name: details?.business_name ?? '',
    store_type: details?.store_type ?? '',
    category: details?.category ?? '',
    tier: details?.tier ?? (form.plans.length === 1 ? form.plans[0].id : ''),
  });
  const [accept, setAccept] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (patch) => {
    setStore((s) => ({ ...s, ...patch }));
    setError(null);
  };
  const plan = form.plans.find((p) => p.id === store.tier);

  async function submit(e) {
    e.preventDefault();
    if (page === 1) {
      if (store.business_name.trim().length < 2) return setError('Type your business name.');
      if (!store.store_type) return setError('Choose what kind of store it is.');
      if (!store.category) return setError('Choose what you mostly sell.');
      setError(null);
      window.scrollTo(0, 0);
      return setPage(2);
    }
    if (!plan) return setError('Choose a plan.');
    if (!accept) return setError('Tick the box to agree to the terms.');
    setBusy(true);
    setError(null);
    try {
      const saved = await saveSignupDetails({ ...store, accept, terms_version: form.terms_version });
      queryClient.setQueryData(['signup', 'me', user.id], (s) => ({ ...s, details: saved.details }));
      onSaved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg px-4 py-8">
      <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6">
        <div className="flex justify-center">
          <BrandLockup tone="dark" />
        </div>
        <div>
          <p className="text-xs font-medium text-muted">Step {page} of 3</p>
          <h1 className="font-display text-lg font-semibold">{page === 1 ? 'Your store' : 'Your plan'}</h1>
        </div>

        {page === 1 ? (
          <>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted">Business name</span>
              <input
                value={store.business_name}
                maxLength={60}
                autoComplete="organization"
                onChange={(e) => set({ business_name: e.target.value })}
                placeholder="Ada's Thrift"
                className={INPUT}
              />
            </label>
            <fieldset>
              <legend className="mb-1 text-xs font-medium text-muted">What kind of store is it?</legend>
              <div className="space-y-2">
                {form.store_types.map((t) => (
                  <Choice key={t.value} name="type" on={store.store_type === t.value} onPick={() => set({ store_type: t.value })}>
                    <span className="block text-sm font-semibold text-ink">{t.label}</span>
                    <span className="block text-xs text-muted">{t.about}</span>
                  </Choice>
                ))}
              </div>
            </fieldset>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted">What do you mostly sell?</span>
              <select value={store.category} onChange={(e) => set({ category: e.target.value })} className={INPUT}>
                <option value="">Choose…</option>
                {form.categories.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <>
            <fieldset>
              <legend className="sr-only">Plan</legend>
              <div className="space-y-2">
                {form.plans.map((p) => (
                  <Choice
                    key={p.id}
                    name="plan"
                    on={store.tier === p.id}
                    onPick={() => {
                      set({ tier: p.id });
                      // Each plan has terms of its own.
                      setAccept(false);
                    }}
                  >
                    <span className="flex justify-between gap-3 text-sm font-semibold text-ink">
                      {p.name}
                      <span>{formatNaira(p.price)} a month</span>
                    </span>
                    {p.summary ? <span className="block text-xs text-muted">{p.summary}</span> : null}
                  </Choice>
                ))}
              </div>
              <p className="mt-2 text-xs text-muted">
                <a href="/#plans" target="_blank" rel="noreferrer" className="font-semibold text-green">
                  Compare the plans
                </a>
                . You can change it, and add extras, from your dashboard later.
              </p>
            </fieldset>
            {plan ? (
              <div>
                <h2 className="text-xs font-semibold text-ink">The terms for {plan.name}</h2>
                <ul className="mt-1.5 max-h-52 list-disc space-y-1.5 overflow-y-auto rounded-lg bg-surface-2 py-3 pl-7 pr-3 text-xs leading-relaxed text-text">
                  {plan.terms.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
                <label className="mt-3 flex items-start gap-2 text-sm text-ink">
                  <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} className="mt-0.5 h-4 w-4 accent-green" />
                  I agree to these terms
                </label>
              </div>
            ) : null}
          </>
        )}

        {error ? (
          <p role="alert" className="rounded-lg bg-red-lt px-3 py-2 text-xs text-red">
            {error}
          </p>
        ) : null}

        <div className="flex gap-2">
          {page === 2 ? (
            <button type="button" onClick={() => setPage(1)} className="rounded-pill border border-line px-5 py-2.5 text-sm font-semibold text-ink">
              Back
            </button>
          ) : null}
          <button type="submit" disabled={busy} className="flex-1 rounded-pill bg-green px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-60">
            {busy ? 'Saving…' : 'Continue'}
          </button>
        </div>

        <button type="button" onClick={onSkip} className="w-full text-center text-xs text-muted hover:text-ink">
          Rather answer on WhatsApp? Skip this
        </button>
        <p className="text-center text-[11px] text-muted">
          Signed in as {user.email}.{' '}
          <button type="button" onClick={signOut} className="font-medium text-green hover:underline">
            Sign out
          </button>
        </p>
      </form>
    </div>
  );
}

function Choice({ name, on, onPick, children }) {
  return (
    <label className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${on ? 'border-green bg-green-lt' : 'border-line'}`}>
      <input type="radio" name={name} checked={on} onChange={onPick} className="mt-0.5 h-4 w-4 shrink-0 accent-green" />
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}
