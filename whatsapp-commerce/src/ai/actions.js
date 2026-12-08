import { getConversation, saveConversation } from '../bot/state.js';
import { getDb } from '../db.js';
import { config } from '../config.js';
import { money } from '../bot/cart.js';
import { bookingAction } from '../bookings.js';
import { captureLead } from '../leads.js';
import { createCheckoutSession } from '../payments/stripe.js';
import { placeCartOrder } from './storeTools.js';

/*
 * Confirm before acting. The AI agent's action tools (checkout, book, move_booking, cancel_booking, create_enquiry,
 * send_payment_link) never act themselves: they check the details and leave ONE pending action on the conversation
 * (conv.data.pendingAction) with a summary built here in code from checked data. The customer sees that summary with
 * ✅ / ❌ buttons, and only their "yes" (the button, or a plain "yes" typed back) makes the server carry it out.
 * Whatever the model writes, nothing is ordered, booked, cancelled or sent without that yes.
 */

export const PENDING_MS = 15 * 60 * 1000;

/** Store the action waiting for the customer's yes (replaces any earlier one). */
export function setPending(conv, kind, args, summary) {
  conv.data.pendingAction = { kind, args, summary: String(summary).slice(0, 900), at: Date.now(), shown: false };
}

/** The action waiting for a yes, or null (an old one is dropped). */
export function pendingAction(conv) {
  const p = conv?.data?.pendingAction;
  if (!p) return null;
  if (!p.kind || !(Date.now() - Number(p.at || 0) < PENDING_MS)) { delete conv.data.pendingAction; return null; }
  return p;
}

const BUT = /\b(but|change|instead|wait|not|no|actually|remove|add|swap|different|another|cancel|hold)\b|\?/i;
/** A plain yes to the summary: "yes", "yes please", "ok go ahead", "book it" – not "yes but make it large". */
export function isYes(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!👍✅🙂😊]+$/u, '').trim();
  if (!t || t.length > 40 || BUT.test(t)) return false;
  return /^(y|ya|yes+|yeah|yep|yup|sure|ok|okay|k|confirm(ed)?|go ahead|do it|please do|place it|book it|send it|correct|right|that'?s (right|correct|fine|great|perfect)|sounds good|perfect|great|absolutely|definitely|please|yes please|go for it)\b/.test(t);
}
/** A plain no: "no", "cancel", "not now", "don't". */
export function isNo(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!]+$/, '').trim();
  return !!t && t.length <= 40 && /^(n|no+|nope|nah|cancel( it| that)?|stop|don'?t|do not|not now|not yet|wait|hold on|never ?mind|forget it|no thanks|no thank you)\b/.test(t);
}

const YES_TITLE = { checkout: '✅ Place order', book: '✅ Book it', move_booking: '✅ Move it', cancel_booking: '✅ Yes, cancel', enquiry: '✅ Send it', payment_link: '✅ Send link' };
const NO_TITLE = { cancel_booking: '❌ Keep it' };
const QUESTION = { checkout: 'Shall I place this order?', book: 'Shall I book it?', move_booking: 'Shall I move it?', cancel_booking: 'Cancel this booking?', enquiry: 'Shall I send this to the team?', payment_link: 'Shall I send the link?' };

/** The summary with ✅ / ❌ buttons. */
export function pendingMessage(p) {
  return { type: 'buttons', text: `${p.summary}\n\n${QUESTION[p.kind] || 'Shall I go ahead?'}`, buttons: [{ id: 'act_yes', title: YES_TITLE[p.kind] || '✅ Yes' }, { id: 'act_no', title: NO_TITLE[p.kind] || '❌ No' }] };
}

/** The customer said no: drop it. */
/** One line in the automation log per AI action the customer said yes or no to (the weekly report counts them). */
export function logAction(ctx, kind, status, detail = null) {
  try {
    getDb().prepare("INSERT INTO automation_log (tenant_id, wa_id, kind, ref, status, channel, detail) VALUES (?, ?, 'ai_action', ?, ?, 'chat', ?)")
      .run(ctx.tenant.id, ctx.conv.waId, String(kind || 'action'), status, detail ? String(detail).slice(0, 300) : null);
  } catch (e) { console.warn('[ai action log]', e.message); }
}

export function declinePending(ctx) {
  const p = pendingAction(ctx.conv);
  delete ctx.conv.data.pendingAction;
  if (p) logAction(ctx, p.kind, 'declined', p.summary);
  const what = { checkout: 'No order has been placed', book: 'Nothing has been booked', move_booking: 'Your booking stays as it was', cancel_booking: 'Your booking is kept', enquiry: 'Nothing has been sent', payment_link: 'No link has been sent' }[p?.kind] || 'Nothing has been done';
  return ctx.reply({ type: 'text', text: `No problem – ${what}. What would you like to change?` });
}

/** The customer said yes: carry out the stored action (checked again here – things may have changed). */
export async function runPending(ctx) {
  const p = pendingAction(ctx.conv);
  delete ctx.conv.data.pendingAction;
  if (!p) return ctx.reply({ type: 'text', text: 'Sorry, that has expired. Tell me again what you would like and I’ll set it up.' });
  const a = p.args || {};
  if (p.kind !== 'checkout') logAction(ctx, p.kind, 'done', p.summary); // checkout is logged below, once we know it went through
  switch (p.kind) {
    case 'checkout': {
      // the order tools work on the stored conversation: save ours first, reload afterwards
      saveConversation(ctx.conv);
      const r = await placeCartOrder({ tenant: ctx.tenant, waId: ctx.conv.waId, deliver: (m) => ctx.reply(m) }, a);
      const fresh = getConversation(ctx.tenant.id, ctx.conv.waId);
      Object.assign(ctx.conv, { cart: fresh.cart, data: fresh.data, state: fresh.state });
      delete ctx.conv.data.pendingAction;
      logAction(ctx, 'checkout', r.ok ? 'done' : 'failed', r.ok ? `Order ${r.order}` : r.error);
      if (r.ok) { if (!r.sent) ctx.reply({ type: 'text', text: `✅ Order *${r.order}* placed. Thank you!` }); return true; }
      return ctx.reply({ type: 'buttons', text: `Sorry, I couldn't place the order: ${String(r.error || '').replace(/^could not create order: /, '')}`, buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'cart', title: '🛒 View basket' }] });
    }
    case 'book':
    case 'move_booking':
      ctx.conv.data.booking = { ...a.draft };
      return bookingAction(ctx, 'bconfirm');
    case 'cancel_booking':
      return bookingAction(ctx, 'bcxl', String(a.id));
    case 'enquiry':
      return captureLead(ctx, a);
    case 'payment_link': return sendPaymentLink(ctx, a.orderId);
    default:
      return ctx.reply({ type: 'text', text: 'Sorry, something went wrong. Type *human* to ask our team.' });
  }
}

async function sendPaymentLink(ctx, orderId) {
  const S = ctx.S;
  const d = getDb();
  const o = d.prepare('SELECT * FROM orders WHERE tenant_id = ? AND id = ? AND wa_id = ?').get(ctx.tenant.id, orderId, ctx.conv.waId);
  if (!o || o.status === 'cancelled' || o.payment_status === 'paid') return ctx.reply({ type: 'text', text: 'That order is already paid or no longer open – nothing to pay. 🙂' });
  let url = o.checkout_url;
  if (!url && S.payments?.stripe?.secretKey) {
    try {
      const s = await createCheckoutSession({ secretKey: S.payments.stripe.secretKey, amount: o.subtotal, currency: o.currency || S.business.currency || 'GBP', orderRef: o.store_order_name, description: `Order ${o.store_order_name}`, successUrl: `${config.publicUrl}/r/${o.receipt_token}?paid=1`, cancelUrl: `${config.publicUrl}/r/${o.receipt_token}`, metadata: { tenant_id: ctx.tenant.id, order_id: String(o.id) } });
      url = s.url;
      d.prepare('UPDATE orders SET checkout_url = ?, stripe_session_id = ? WHERE id = ?').run(s.url, s.id, o.id);
    } catch (e) {
      console.warn('[payment link]', ctx.tenant.id, e.message);
    }
  }
  if (!url) return ctx.reply({ type: 'buttons', text: "Sorry, I couldn't make a payment link just now. Our team will send you one.", buttons: [{ id: 'human', title: '🙋 Talk to a person' }] });
  return ctx.reply({ type: 'cta', text: `💳 Order *${o.store_order_name}* – ${money(o.subtotal, S.business.currencySymbol || '£')}\nPay securely here:`, buttonText: 'Pay now', url });
}
/** They asked for a person in so many words, or an order went wrong – a handover with no extra question (engine.js, storeTools.js). */
export const asksForPerson = (s) => /\b(human|real person|a person|some(one|body) (from|on|at)|member of (staff|the team)|staff|your team|the team|an? agent|manager|owner|speak (to|with)|talk (to|with)|call me|ring me|call ?back|never arrived|not arrived|hasn'?t arrived|missing|damaged|broken|wrong order)\b/i.test(String(s || ''));
/**
 * May the assistant hand this chat to a person now? Yes when they asked for one, or said yes to our offer of one
 * ("Would you like me to pass this to the team?" → "yes please"). Reads this chat's last message each way.
 */
export function handoverAsked(tenantId, waId, text) {
  if (asksForPerson(text)) return true;
  if (!isYes(text)) return false;
  const row = getDb().prepare("SELECT body FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'out' ORDER BY id DESC LIMIT 1").get(tenantId, waId);
  let said = '';
  try { const b = JSON.parse(row?.body || '{}'); said = b.text || b.body || b.interactive?.body?.text || ''; } catch { /* not JSON */ }
  return /\b(team|someone|person|colleague|staff|human)\b/i.test(said) && /\?/.test(said);
}
