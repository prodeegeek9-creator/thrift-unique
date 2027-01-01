// "Add product" is a deep link into the bot, not a form.
//
// The mockups put "Open WhatsApp" as the primary green button and "Add
// manually" as a secondary outline below it, which inverts the usual
// assumption: the conversational flow is the product, and the web form is the
// fallback for when a seller is already at a desk. Every listing surface
// should lead here first.

import { useSyncExternalStore } from 'react';
import { checkedWhatsappNumber } from './phone.js';

// The number in use. The console can move to a spare without a deploy, so the
// one built in is only the first guess: the last one heard of is remembered,
// and the Worker is asked once per visit.
const BUILT_IN = import.meta.env.VITE_WHATSAPP_NUMBER;
const KEPT = 'vw-whatsapp-number';
const isNumber = (v) => /^\d{10,15}$/.test(v ?? '');
let botNumber = BUILT_IN;
try {
  const kept = localStorage.getItem(KEPT);
  if (BUILT_IN && isNumber(kept)) botNumber = kept;
} catch { /* storage switched off */ }

const listeners = new Set();
let asked = false;

async function refresh() {
  try {
    const res = await fetch('/api/whatsapp-number');
    const { phone } = res.ok ? await res.json() : {};
    if (!isNumber(phone) || phone === botNumber) return;
    botNumber = phone;
    listeners.forEach((l) => l());
    localStorage.setItem(KEPT, phone);
  } catch { /* the one we have stands */ }
}

// Called once, at the top of the app, so that every link below is drawn again
// if the number turns out to have moved.
export function useBotNumber() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      if (!asked && BUILT_IN) {
        asked = true;
        refresh();
      }
      return () => listeners.delete(listener);
    },
    () => botNumber
  );
}

export function botConfigured() {
  return Boolean(botNumber);
}

export function checkStoreWhatsapp(raw) {
  return checkedWhatsappNumber(raw, botNumber);
}

// For somebody with an account but no store yet: the bot is where a store
// gets set up, so this is the way forward rather than a support ticket.
// The platform number as a person reads it: 2348154765611 → +234 815 476 5611.
// Where businesses message to open a store, so the homepage prints it as well
// as linking it, for somebody who wants to save it or dial it.
export function botNumberDisplay() {
  const n = String(botNumber ?? '').replace(/\D/g, '');
  if (!n) return null;
  const m = /^(234)(\d{3})(\d{3})(\d{4})$/.exec(n);
  return m ? `+${m[1]} ${m[2]} ${m[3]} ${m[4]}` : `+${n}`;
}

// With a web account's code (VW-…), the bot opens the store for that account
// and doesn't ask for an email (worker/routes/signup.js).
export function setupDeepLink(code = null) {
  if (!botNumber) return null;
  const text = code ? `Hi! I want to set up my store. My Vendwyze code is ${code}` : 'Hi! I want to set up my store.';
  return `https://wa.me/${botNumber}?text=${encodeURIComponent(text)}`;
}

// The bot answers one number for every tenant, so the opening message has to
// say which business is talking. A seller who owns two stores otherwise lists
// a jacket against whichever one the session last saw.
//
// This is a hint, not an authorisation: the Worker resolves the real tenant
// from the sender's WhatsApp number against tenants.whatsapp_number, and a
// tag that disagrees with that lookup loses. It exists so the common case —
// one seller, one number, several stores — lands in the right place without
// an extra round of questions.
export function listingDeepLink(tenant, { prefill } = {}) {
  if (!botNumber) return null;

  const lines = ['Hi! I want to list a new item.'];
  if (tenant?.slug) lines.push(`Store: ${tenant.slug}`);
  if (prefill) lines.push(prefill);

  return `https://wa.me/${botNumber}?text=${encodeURIComponent(lines.join('\n'))}`;
}

// The support entry point behind the Help nav item. Business tier gets a
// dedicated support bot; everyone else reaches the same number with a subject
// line that routes them.
export function supportDeepLink(tenant) {
  if (!botNumber) return null;
  const text = tenant?.slug
    ? `Support request — store: ${tenant.slug}`
    : 'Support request';
  return `https://wa.me/${botNumber}?text=${encodeURIComponent(text)}`;
}
