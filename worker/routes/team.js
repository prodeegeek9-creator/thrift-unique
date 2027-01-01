import { require_, originOf } from '../lib/env.js';
import { db } from '../lib/supabase.js';
import { json } from '../lib/http.js';
import { requireMember, refuseMember, NotMember } from '../lib/member.js';
import { EMAIL, generateInvite } from '../lib/accounts.js';
import { planForFeature } from '../lib/plans.js';
import { entitlements, refusalIn } from '../lib/limits.js';

// Adding a colleague to a store.
//
// This is here rather than in the browser for one reason: a membership row
// needs a user_id, and turning "ada@example.com" into a user_id means reading
// auth.users. That table is not in the exposed schema and should not be — it
// holds the password hash and every recovery token. The Worker resolves the
// address through user_id_for_email(), a function only service_role may
// execute, and writes the membership itself.
//
// No email is sent — see lib/accounts.js. The owner gets a link and sends it
// however they already talk to their staff.

const ROLES = ['owner', 'manager', 'staff'];

export async function handleTeam(request, env, path) {
  const rest = path.slice('/api/team'.length) || '/';

  if (rest === '/invite' && request.method === 'POST') {
    return invite(request, env);
  }

  return json({ error: 'Not found' }, 404);
}

async function invite(request, env) {
  const cfg = require_(env, 'supabaseUrl', 'serviceKey');

  // Where the invited colleague lands after setting a password. Without it
  // they finish on Supabase's own page instead of in the store, which looks
  // like the invitation went wrong.
  cfg.publicOrigin = originOf(request, cfg);

  const body = await request.json().catch(() => ({}));
  const tenantId = body?.tenant;
  const email = String(body?.email ?? '').trim().toLowerCase();
  const role = String(body?.role ?? '').trim();
  const name = String(body?.name ?? '').trim().slice(0, 80) || null;

  let member;
  try {
    // Owner only. A manager who could add staff could add an owner, which is
    // the same thing as promoting themselves.
    member = await requireMember(request, cfg, tenantId, { roles: ['owner'] });
  } catch (err) {
    if (err instanceof NotMember) return refuseMember(err);
    throw err;
  }

  if (!EMAIL.test(email)) return json({ error: "That doesn't look like an email address." }, 400);
  if (!ROLES.includes(role)) return json({ error: 'Pick a role.' }, 400);

  // The UI hides the Team screen behind the same flag, but the UI hiding
  // something is not the same as the server refusing it.
  const flag = await db(cfg).one(
    'tenant_features',
    `tenant_id=eq.${member.tenantId}&flag=eq.team&select=enabled`
  );
  if (!flag?.enabled) {
    const plan = planForFeature('team');
    return json({ error: plan ? `Adding staff is part of the ${plan.name} plan.` : "Adding staff isn't part of your plan." }, 403);
  }

  // Does this person already have an account? Two quite different outcomes,
  // and the seller should be told which one happened.
  const existingId = await db(cfg).rpc('user_id_for_email', { addr: email });
  const userId = typeof existingId === 'string' ? existingId : null;

  // Asked before an account is made for somebody new; the database refuses a
  // place beyond the limit either way (migration 0056).
  const places = (await entitlements(cfg, member.tenantId))?.limits?.find((l) => l.meter === 'team_members');
  const full = places?.allowance != null && places.used >= places.allowance;

  if (userId) {
    const already = await db(cfg).one(
      'tenant_members',
      `tenant_id=eq.${member.tenantId}&user_id=eq.${userId}&select=role`
    );
    if (already) {
      return json({ error: 'They are already on this team.', role: already.role }, 409);
    }

    if (full) return json({ error: fullMessage(places.allowance) }, 409);
    try {
      await addMember(cfg, member, { userId, email, name, role, accepted: true });
    } catch (err) {
      const refused = refusalIn(err);
      if (refused) return json({ error: refused.message }, 409);
      throw err;
    }

    // No link: they already have a password and can simply sign in. Sending
    // an invite link to an existing account would be an extra step that
    // achieves nothing.
    return json({ status: 'added', email, role, link: null });
  }

  if (full) return json({ error: fullMessage(places.allowance) }, 409);

  let created;
  try {
    created = await generateInvite(cfg, email, {
      origin: cfg.publicOrigin ?? null,
      landing: '/welcome',
      data: { invited_to: member.tenantId, display_name: name },
    });
  } catch (err) {
    console.error('invite link failed:', err?.message ?? err);
    return json({ error: 'Could not create an invitation just now. Try again shortly.' }, 502);
  }

  if (!created?.userId) {
    return json({ error: 'Could not create an invitation just now. Try again shortly.' }, 502);
  }

  try {
    await addMember(cfg, member, { userId: created.userId, email, name, role, accepted: false });
  } catch (err) {
    const refused = refusalIn(err);
    if (refused) return json({ error: refused.message }, 409);
    throw err;
  }

  return json({ status: 'invited', email, role, link: created.link });
}

const fullMessage = (n) =>
  `Your plan's limit for team members is ${n}. Remove someone, or move to a bigger plan.`;

async function addMember(cfg, actor, { userId, email, name, role, accepted }) {
  const now = new Date().toISOString();

  await db(cfg).insert(
    'tenant_members',
    {
      tenant_id: actor.tenantId,
      user_id: userId,
      role,
      display_name: name,
      email,
      invited_by: actor.userId,
      invited_at: now,
      // Somebody who already had an account is on the team the moment the row
      // exists. Somebody being invited is not on it until they open the link.
      accepted_at: accepted ? now : null,
    },
    { onConflict: 'tenant_id,user_id', returning: false }
  );
}
