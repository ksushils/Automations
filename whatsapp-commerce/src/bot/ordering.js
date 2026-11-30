/*
 * Ordering on/off, busy mode, opening hours, prep time, tips, service charge and checkout questions.
 *
 * ordering.status:        'open' (default) | 'busy' (orders still taken, longer wait) | 'paused' (no orders)
 * ordering.pausedMessage: what customers see while paused (optional)
 * ordering.prepMinutes:   usual time until the order is ready / delivered (0 = don't say)
 * ordering.busyMinutes:   the wait while busy (0 = prepMinutes + 20)
 * ordering.hours:         { enabled, sun, mon, … sat }: "11:30-14:00, 17:00-23:00"; empty = closed that day.
 *                         When closed, time slots (if on) still let customers pre-order for later.
 * ordering.tips:          { enabled, percents: [10, 15] }
 * ordering.serviceCharge: { percent, fixed, label }
 * ordering.questions:     one question per line; a * at the end makes it required.
 */

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const round = (n) => Math.round(n * 100) / 100;

function zoned(now, timeZone) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { dow: DAYS.indexOf(String(p.weekday).toLowerCase().slice(0, 3)), minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** "11:30-14:00, 17:00-01:00" → [[690, 840], [1020, 1500]] (an end before the start runs past midnight) */
export function parseHours(text) {
  const out = [];
  for (const part of String(text || '').split(/[,;]/)) {
    const m = part.trim().match(/^(\d{1,2})(?::|\.)?(\d{2})?\s*(?:-|–|to)\s*(\d{1,2})(?::|\.)?(\d{2})?$/i);
    if (!m) continue;
    const start = Number(m[1]) * 60 + Number(m[2] || 0);
    let end = Number(m[3]) * 60 + Number(m[4] || 0);
    if (start >= 1440 || end > 1440) continue;
    if (end <= start) end += 1440;
    out.push([start, end]);
  }
  return out;
}

const hhmm = (min) => `${String(Math.floor((min % 1440) / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** Is the shop inside its ordering hours right now? Also says when it next opens. */
export function hoursState(hours, { now = new Date(), timeZone = 'Europe/London' } = {}) {
  if (!hours?.enabled) return { open: true };
  const { dow, minutes } = zoned(now, timeZone);
  const today = parseHours(hours[DAYS[dow]]);
  const yesterday = parseHours(hours[DAYS[(dow + 6) % 7]]);
  if (today.some(([s, e]) => minutes >= s && minutes < e) || yesterday.some(([, e]) => e > 1440 && minutes < e - 1440)) return { open: true };
  const later = today.filter(([s]) => s > minutes).sort((a, b) => a[0] - b[0])[0];
  if (later) return { open: false, next: `today at ${hhmm(later[0])}` };
  for (let i = 1; i <= 7; i++) {
    const d = (dow + i) % 7;
    const first = parseHours(hours[DAYS[d]]).sort((a, b) => a[0] - b[0])[0];
    if (first) return { open: false, next: `${i === 1 ? 'tomorrow' : DAY_NAMES[d]} at ${hhmm(first[0])}` };
  }
  return { open: false, next: null };
}

/**
 * Can customers order right now?
 * Returns { ok, mode: 'open'|'busy'|'paused'|'closed', preorder, message, waitMinutes }
 */
export function orderingState(S, { now = new Date() } = {}) {
  const O = S.ordering || {};
  const prep = Math.max(0, Number(O.prepMinutes) || 0);
  if (O.status === 'paused') {
    return { ok: false, mode: 'paused', message: String(O.pausedMessage || '').trim() || "Sorry, we're not taking orders right now. Please try again a little later. 🙏" };
  }
  const h = hoursState(O.hours, { now, timeZone: S.business?.timezone || 'Europe/London' });
  if (!h.open) {
    if (O.slots?.enabled) return { ok: true, mode: 'closed', preorder: true, message: `We're closed right now${h.next ? ` (we open ${h.next})` : ''}, but you can order now for a later time.` };
    return { ok: false, mode: 'closed', message: `Sorry, we're closed right now${h.next ? ` – we open again ${h.next}` : ''}. You can still browse and ask us anything.` };
  }
  if (O.status === 'busy') {
    const wait = Math.max(0, Number(O.busyMinutes) || 0) || (prep ? prep + 20 : 0);
    return { ok: true, mode: 'busy', waitMinutes: wait, message: `Heads up: we're very busy right now${wait ? `, so orders are taking about ${wait} minutes` : ' and orders may take longer than usual'}. 🙏` };
  }
  return { ok: true, mode: 'open', waitMinutes: prep };
}

/** "Ready for collection in about 25 minutes." – only when there is no time slot and the shop set a prep time. */
export function readyText(S, { fulfilment, slot, now = new Date() } = {}) {
  if (slot || fulfilment === 'online_checkout') return '';
  const st = orderingState(S, { now });
  if (!st.ok || st.preorder || !st.waitMinutes) return '';
  return fulfilment === 'pickup' ? `⏱️ Ready for collection in about ${st.waitMinutes} minutes.` : `⏱️ Estimated delivery in about ${st.waitMinutes} minutes.`;
}

// ---------- tips & service charge ----------
export function tipPercents(O) {
  if (!O?.tips?.enabled) return [];
  const list = (Array.isArray(O.tips.percents) ? O.tips.percents : String(O.tips.percents || '').split(','))
    .map(Number).filter((n) => n > 0 && n <= 50);
  return (list.length ? list : [10, 15]).slice(0, 2);
}

/** Tip for an order: co.tip = { percent } or { amount }. Based on the items after any discount. */
export function tipAmount(tip, base) {
  if (!tip) return 0;
  if (Number(tip.amount) > 0) return round(Math.min(Number(tip.amount), 500));
  if (Number(tip.percent) > 0) return round((Math.max(0, base) * Math.min(Number(tip.percent), 50)) / 100);
  return 0;
}

export function serviceCharge(O, base) {
  const sc = O?.serviceCharge || {};
  const v = round((Math.max(0, base) * Math.min(Math.max(0, Number(sc.percent) || 0), 30)) / 100 + Math.max(0, Number(sc.fixed) || 0));
  return v > 0 ? v : 0;
}
export const serviceLabel = (O) => String(O?.serviceCharge?.label || '').trim() || 'Service charge';

// ---------- checkout questions ----------
/** "Any allergies?\nGift message *" → [{ text, required }] (max 5) */
export function checkoutQuestions(O) {
  const raw = Array.isArray(O?.questions) ? O.questions.map((q) => (typeof q === 'string' ? q : `${q.text || ''}${q.required ? ' *' : ''}`)).join('\n') : String(O?.questions || '');
  return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 5).map((l) => {
    const required = /\*\s*$/.test(l);
    return { text: l.replace(/\s*\*\s*$/, '').slice(0, 200), required };
  }).filter((q) => q.text);
}

/** The questions and answers as note lines for the shop. */
export const answersText = (answers = []) => answers.filter((a) => a && a.answer).map((a) => `${a.question} ${a.answer}`).join('\n');

// ---------- staff commands from a staff WhatsApp number ----------
/** "pause orders", "busy 40", "open" → the settings change, or null when it isn't a command. */
export function staffCommand(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!]+$/, '');
  if (/^(pause|stop|close)( taking)? orders?$|^orders? (off|paused|closed)$/.test(t)) return { status: 'paused' };
  const busy = t.match(/^busy(?: mode)?(?: (\d{1,3})(?: ?(?:mins?|minutes))?)?$/);
  if (busy) return { status: 'busy', ...(busy[1] ? { busyMinutes: Math.min(Number(busy[1]), 240) } : {}) };
  if (/^(open|resume|start)( taking)? orders?$|^orders? (on|open)$|^not busy$/.test(t)) return { status: 'open' };
  return null;
}

/** The trust line under a "Pay now" button. */
export function payTrustLine({ stripe = false, store = '' } = {}) {
  if (stripe) return '🔒 Secure card payment by Stripe – Apple Pay and Google Pay work too. We never see your card details.';
  if (store === 'shopify' || store === 'woocommerce') return '🔒 You pay on our own website\'s secure checkout.';
  return '🔒 You pay on a secure payment page.';
}
