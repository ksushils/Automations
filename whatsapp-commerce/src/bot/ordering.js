import { hoursFromText, openStatus } from '../hours.js';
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

// ---------- closures: holidays and days off ----------
// England & Wales bank holidays (gov.uk). Scotland and Northern Ireland differ: owners there add their own days.
export const UK_BANK_HOLIDAYS = {
  '2026-01-01': "New Year's Day", '2026-04-03': 'Good Friday', '2026-04-06': 'Easter Monday', '2026-05-04': 'Early May bank holiday', '2026-05-25': 'Spring bank holiday', '2026-08-31': 'Summer bank holiday', '2026-12-25': 'Christmas Day', '2026-12-28': 'Boxing Day (substitute day)',
  '2027-01-01': "New Year's Day", '2027-03-26': 'Good Friday', '2027-03-29': 'Easter Monday', '2027-05-03': 'Early May bank holiday', '2027-05-31': 'Spring bank holiday', '2027-08-30': 'Summer bank holiday', '2027-12-27': 'Christmas Day (substitute day)', '2027-12-28': 'Boxing Day (substitute day)',
};

const ymdIn = (date, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

/** Why the shop is closed on this date (YYYY-MM-DD), or null. ordering.closures: [{ from, to, note }]; ordering.bankHolidays: true. */
export function closedOn(O, ymd) {
  for (const c of Array.isArray(O?.closures) ? O.closures : []) {
    if (c?.from && ymd >= String(c.from).slice(0, 10) && ymd <= String(c.to || c.from).slice(0, 10)) return String(c.note || '').trim() || 'closed';
  }
  if (O?.bankHolidays && UK_BANK_HOLIDAYS[ymd]) return UK_BANK_HOLIDAYS[ymd];
  return null;
}

/** The next day (within 3 weeks) that isn't a closure, as "Tuesday 30 December"; null if none found. */
export function nextOpenDay(O, { now = new Date(), timeZone = 'Europe/London' } = {}) {
  for (let i = 1; i <= 21; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    if (!closedOn(O, ymdIn(d, timeZone))) return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone });
  }
  return null;
}

/** Closures in the next N days, for the AI and the dashboard: [{ ymd, label, note }]. */
export function upcomingClosures(O, { now = new Date(), timeZone = 'Europe/London', days = 14 } = {}) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    const ymd = ymdIn(d, timeZone);
    const why = closedOn(O, ymd);
    if (why) out.push({ ymd, label: i === 0 ? 'today' : i === 1 ? 'tomorrow' : d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone }), note: why });
  }
  return out;
}

const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
/**
 * "closed today", "closed tomorrow", "closed monday", "closed 25/12", "closed 24/12-27/12 for Christmas", "open today".
 * → { add: { from, to, note } } | { remove: ymd } | null. Dates are the shop's local dates.
 */
export function closureCommand(text, { now = new Date(), timeZone = 'Europe/London' } = {}) {
  const t = String(text || '').trim().replace(/[.!]+$/, ''); // the note keeps the owner's capitals
  const m = t.match(/^(closed|open|not closed)\s+(?:on\s+)?(today|tomorrow|mon|tue|wed|thu|fri|sat|sun)[a-z]*(?:\s+(?:for|–|-)\s+(.{1,40}))?$/i) || t.match(/^(closed|open|not closed)\s+(?:on\s+)?(\d{1,2}\/\d{1,2})(?:\s*(?:-|–|to)\s*(\d{1,2}\/\d{1,2}))?(?:\s+(?:for|–|-)\s+(.{1,40}))?$/i);
  if (!m) return null;
  m[1] = m[1].toLowerCase();
  m[2] = m[2].toLowerCase();
  const today = ymdIn(now, timeZone);
  const toYmd = (word) => {
    if (word === 'today') return today;
    if (word === 'tomorrow') return ymdIn(new Date(now.getTime() + 86400000), timeZone);
    if (word in DAY_INDEX) {
      for (let i = 0; i < 7; i++) { const d = new Date(now.getTime() + i * 86400000); if (new Date(`${ymdIn(d, timeZone)}T12:00:00Z`).getUTCDay() === DAY_INDEX[word]) return ymdIn(d, timeZone); }
    }
    const dm = String(word).match(/^(\d{1,2})\/(\d{1,2})$/);
    if (dm) {
      let y = Number(today.slice(0, 4));
      const s = `${y}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
      if (s < today) y++; // "25/12" in January means next December
      return `${y}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
    }
    return null;
  };
  const isDate = /\//.test(m[2]);
  const from = toYmd(isDate ? m[2] : m[2].slice(0, 3) in DAY_INDEX ? m[2].slice(0, 3) : m[2]);
  const to = isDate && m[3] ? toYmd(m[3]) : from;
  const note = String((isDate ? m[4] : m[3]) || '').trim();
  if (!from || !to || to < from) return null;
  return m[1] === 'closed' ? { add: { from, to, note } } : { remove: from };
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
  const tz = S.business?.timezone || 'Europe/London';
  const closedWhy = closedOn(O, ymdIn(now, tz));
  if (closedWhy) {
    const next = nextOpenDay(O, { now, timeZone: tz });
    const why = closedWhy === 'closed' ? '' : ` (${closedWhy})`;
    if (O.slots?.enabled) return { ok: true, mode: 'closed', preorder: true, message: `We're closed today${why}, but you can order now for a later day.` };
    return { ok: false, mode: 'closed', message: `Sorry, we're closed today${why}${next ? ` – we're open again ${next}` : ''}. You can still ask us anything.` };
  }
  const h = hoursState(O.hours, { now, timeZone: tz });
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

// ---------- seasonal pre-orders ----------
/**
 * ordering.preorder = { enabled, name: 'Christmas', until: '2026-12-20', days: ['2026-12-23', '2026-12-24'], perDay: 40 }
 * While open (today ≤ until), checkout offers only those days, each until perDay orders are booked on it.
 */
export function preorderActive(O, { now = new Date(), timeZone = 'Europe/London' } = {}) {
  const P = O?.preorder;
  if (!P?.enabled || !Array.isArray(P.days) || !P.days.length) return null;
  const today = ymdIn(now, timeZone);
  if (P.until && today > String(P.until).slice(0, 10)) return null;
  const days = P.days.map((d) => String(d).slice(0, 10)).filter((d) => d >= today).sort();
  return days.length ? { name: String(P.name || 'Pre-orders').slice(0, 40), until: P.until || null, days, perDay: Math.max(0, Number(P.perDay) || 0) } : null;
}

const dayLabel = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** The pre-order days as checkout slots, without the full ones. countOn(label) → orders already on that day. */
export function preorderSlots(O, { now, timeZone, countOn = () => 0 } = {}) {
  const P = preorderActive(O, { now, timeZone });
  if (!P) return [];
  return P.days.map((d) => ({ id: `${d}|preorder`, label: `${dayLabel(d)} · ${P.name}` }))
    .filter((s) => !P.perDay || countOn(s.label) < P.perDay);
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

/**
 * Opening hours the owner only wrote in words (About / FAQ: "Tue–Sun 5pm–10pm"), not as ordering hours. Orders are
 * not blocked on hours read from text, but the customer is told before placing one (Grok QA, Dec 2026: an order was
 * taken at 11:05 with no word that the pizzeria opens at 17:00). '' when open, unknown, or ordering hours are set.
 */
export function closedNowNote(S, { now = new Date() } = {}) {
  if (S.ordering?.hours?.enabled) return ''; // real ordering hours: orderingState already handles it
  const tz = S.business?.timezone || 'Europe/London';
  try {
    for (const text of [S.ai?.about, S.ai?.faq]) {
      if (!/\bhours\b|\bopen(?:ing)?\b|\bclosed?\b/i.test(text || '')) continue;
      const days = hoursFromText(text);
      if (!days) continue;
      const st = openStatus(days, tz, now);
      return st.open ? '' : `⏰ Heads up: we're closed right now${st.next ? ` – we open ${st.next}` : ''}. You can still place your order and we'll start on it when we open.`;
    }
  } catch { /* unreadable hours: say nothing */ }
  return '';
}
