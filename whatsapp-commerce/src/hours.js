/*
 * Team hours: when a person can reply in the chat (not the business's opening hours, though often the same).
 * settings.teamHours = { enabled, text: "Mon-Fri 09:00-17:30; Sat 10:00-14:00" } in the business's time zone.
 * Outside them the chat says the team is away and when it's back, and "talk to a person" takes their details instead
 * of promising a quick reply.
 */
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const LABEL = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const day = (s) => DAYS.indexOf(String(s).toLowerCase().slice(0, 3));
const mins = (s) => { const m = String(s).match(/^(\d{1,2})(?::|\.)?(\d{2})?\s*(am|pm)?$/i); if (!m) return null; let h = Number(m[1]) % 24; const ap = (m[3] || '').toLowerCase(); if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; return h * 60 + Number(m[2] || 0); };

/** "Mon-Fri 09:00-17:30; Sat 10:00-14:00" → { 1: [[540, 1050]], …, 6: [[600, 840]] }. Unknown parts are ignored. */
export function parseHours(text) {
  const out = {};
  for (const part of String(text || '').split(/[;\n]+/)) {
    const m = part.trim().match(/^([a-z]{3,9})(?:\s*(?:-|–|to)\s*([a-z]{3,9}))?:?\s+(\d[\d:.]*\s*(?:am|pm)?)\s*(?:-|–|to)\s*(\d[\d:.]*\s*(?:am|pm)?)$/i);
    if (!m) continue;
    const a = day(m[1]), b = m[2] ? day(m[2]) : a, from = mins(m[3]), to = mins(m[4]);
    if (a < 0 || b < 0 || from == null || to == null || to <= from) continue;
    for (let i = a; ; i = (i + 1) % 7) { (out[i] ||= []).push([from, to]); if (i === b) break; }
  }
  return out;
}

function local(now, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  return { dow: day(p.weekday), m: Number(p.hour) * 60 + Number(p.minute) };
}
const hhmm = (m) => { const h = Math.floor(m / 60), mm = m % 60; return `${h % 12 || 12}${mm ? `:${String(mm).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`; };

/** { on, open, next } – on: hours are set; open: a person can reply now; next: "today at 2pm" / "Mon at 9am". */
export function teamStatus(S, now = new Date()) {
  const H = S?.teamHours;
  const days = H?.enabled ? parseHours(H.text) : {};
  if (!Object.keys(days).length) return { on: false, open: true, next: '' };
  const { dow, m } = local(now, S.business?.timezone || 'Europe/London');
  if ((days[dow] || []).some(([a, b]) => m >= a && m < b)) return { on: true, open: true, next: '' };
  for (let k = 0; k < 8; k++) {
    const d = (dow + k) % 7;
    const start = (days[d] || []).map(([a]) => a).filter((a) => k > 0 || a > m).sort((x, y) => x - y)[0];
    if (start != null) return { on: true, open: false, next: `${k === 0 ? 'today' : k === 1 ? 'tomorrow' : LABEL[d]} at ${hhmm(start)}` };
  }
  return { on: true, open: false, next: '' };
}

/*
 * Opening hours written in a shop's own words ("Tuesday – Friday, 10:00 – 17:00", "Tue to Fri, 10am to 5pm",
 * "Tuesday to Sunday, 5pm to 10pm") → { 2: [[600, 1020]], … }, or null if none can be read. The AI is then told
 * "open" or "closed" as a fact: even Claude Sonnet got this wrong when left to compare the times itself (Dec 2026).
 */
const DAY_RE = '(mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\\b\\.?'; // whole day names only (not "month", "satisfaction")
const TIME_RE = '\\d{1,2}(?:[:.]\\d{2})?\\s*(?:am|pm)?';
const DASH = '\\s*(?:-|–|—|to|until|till|through|thru)\\s*';
// "every day 5pm–11pm", "open 7 days a week" = Monday to Sunday
const ALL_DAYS = /\b(?:every\s?day|daily|7\s+days(?:\s+a\s+week)?|seven\s+days(?:\s+a\s+week)?)\b/gi;
const DAY_NC = DAY_RE.replace('(mon', '(?:mon');
const ITEM = `${DAY_NC}(?:${DASH}${DAY_NC})?`;
const SEP = '\\s*(?:,|&|\\band\\b|\\/)\\s*';
export function hoursFromText(text) {
  const out = {};
  // a list of days or ranges before the times: "Mon, Wed & Fri 10-5", "Mon-Thu, Sun: 5pm-11pm" – every day in it
  // counts (only the last one used to, so "Monday, Tuesday … Sunday 5pm–11pm" read as Sunday only: Grok QA, Dec 2026)
  const re = new RegExp(`\\b(${ITEM}(?:${SEP}${ITEM})*)\\s*[,:|]?\\s*(?:from\\s+)?(${TIME_RE})${DASH}(${TIME_RE})`, 'gi');
  const one = new RegExp(`^${DAY_RE}(?:${DASH}${DAY_RE})?$`, 'i');
  let src = String(text || '').replace(ALL_DAYS, 'Monday to Sunday').replace(/\bmidnight\b/gi, '11:59pm').replace(/&#8211;|&ndash;/g, '–');
  // a table read as text: "Monday: Tuesday: … Sunday: 17:00 – 23:00 17:00 – 23:00 …" – the Nth times go with the Nth day
  // (it used to read as "Sunday 17:00 – 23:00" alone, so a Tuesday chat said "we open again on Sunday": Grok QA, Dec 2026)
  const RANGE = `(?:${TIME_RE})${DASH}(?:${TIME_RE})`;
  src = src.replace(new RegExp(`\\b((?:${DAY_NC}\\s*:?\\s*){2,7})((?:${RANGE}\\s*){1,7})`, 'gi'), (all, ds, rs) => {
    const days = [...ds.matchAll(new RegExp(DAY_RE, 'gi'))].map((x) => day(x[1]));
    const ranges = [...rs.matchAll(new RegExp(`(${TIME_RE})${DASH}(${TIME_RE})`, 'gi'))];
    if (ranges.length !== days.length && ranges.length !== 1) return all;
    days.forEach((d, i) => {
      const r = ranges[ranges.length === 1 ? 0 : i];
      let from = mins(r[1].replace(/\s+/g, '')), to = mins(r[2].replace(/\s+/g, ''));
      if (from == null || to == null || d < 0) return;
      if (to <= from && !/am|pm/i.test(r[2]) && to + 720 > from) to += 720;
      if (to > from && !(out[d] ||= []).some(([x, y]) => x === from && y === to)) out[d].push([from, to]);
    });
    return ' ';
  });
  for (const m of src.matchAll(re)) {
    let from = mins(m[2].replace(/\s+/g, '')), to = mins(m[3].replace(/\s+/g, ''));
    if (from == null || to == null) continue;
    if (to <= from && !/am|pm/i.test(m[3]) && to + 720 > from) to += 720; // "10 – 5" means 10am to 5pm
    if (to <= from) continue;
    for (const item of m[1].split(new RegExp(SEP, 'i'))) {
      const d = item.trim().match(one);
      if (!d) continue;
      const a = day(d[1]), b = d[2] ? day(d[2]) : a;
      if (a < 0 || b < 0) continue;
      for (let i = a; ; i = (i + 1) % 7) { if (!(out[i] ||= []).some(([x, y]) => x === from && y === to)) out[i].push([from, to]); if (i === b) break; }
    }
  }
  return Object.keys(out).length ? out : null;
}

/** { open, until, next } for parsed hours at `now` in the shop's time zone. */
export function openStatus(days, timeZone = 'Europe/London', now = new Date()) {
  const { dow, m } = local(now, timeZone);
  const span = (days[dow] || []).find(([a, b]) => m >= a && m < b);
  if (span) return { open: true, until: hhmm(span[1]), next: '' };
  for (let k = 0; k < 8; k++) {
    const d = (dow + k) % 7;
    const start = (days[d] || []).map(([a]) => a).filter((a) => k > 0 || a > m).sort((x, y) => x - y)[0];
    if (start != null) return { open: false, until: '', next: `${k === 0 ? 'today' : k === 1 ? 'tomorrow' : LABEL[d]} at ${hhmm(start)}` };
  }
  return { open: false, until: '', next: '' };
}
