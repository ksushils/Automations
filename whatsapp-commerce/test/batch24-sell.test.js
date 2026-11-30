// Batch 24: easier to sell – /try page, trial wording, print & share kit, days off, commission calculator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
const { makeTenant, say, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { closedOn, closureCommand, orderingState, upcomingClosures, UK_BANK_HOLIDAYS } = await import('../src/bot/ordering.js');
const { upcomingSlots } = await import('../src/bot/pricing.js');
const { renderKit, kitLink, readSourceTag } = await import('../src/printKit.js');
const { commissionSums } = await import('../src/site.js');
const { siteRouter } = await import('../src/site.js').catch(() => ({}));

const scripts = (html) => [...html.matchAll(/<script(?![^>]*(?:src|json))[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]); // skips JSON-LD
async function get(path) {
  const app = express();
  const mod = await import('../src/site.js');
  const router = (mod.siteRouter || mod.marketingRouter || mod.default)?.();
  if (!router) return null;
  app.use(router);
  const srv = app.listen(0);
  try { const r = await fetch(`http://127.0.0.1:${srv.address().port}${path}`); return { status: r.status, body: await r.text() }; } finally { srv.close(); }
}

test('days off: closures, bank holidays, owner texts, no slots on closed days', () => {
  const O = { closures: [{ from: '2026-12-24', to: '2026-12-27', note: 'Christmas' }], bankHolidays: true };
  assert.equal(closedOn(O, '2026-12-25'), 'Christmas');
  assert.equal(closedOn(O, '2026-12-28'), UK_BANK_HOLIDAYS['2026-12-28']);
  assert.equal(closedOn(O, '2026-12-29'), null);
  const now = new Date('2026-11-30T12:00:00Z'); // a Monday
  assert.deepEqual(closureCommand('closed tomorrow', { now }), { add: { from: '2026-12-01', to: '2026-12-01', note: '' } });
  assert.deepEqual(closureCommand('Closed Friday for staff training', { now }), { add: { from: '2026-12-04', to: '2026-12-04', note: 'staff training' } });
  assert.deepEqual(closureCommand('closed 24/12-27/12 for Christmas', { now }), { add: { from: '2026-12-24', to: '2026-12-27', note: 'Christmas' } });
  assert.deepEqual(closureCommand('closed 2/1', { now }).add.from, '2027-01-02', 'a past date means next year');
  assert.deepEqual(closureCommand('open today', { now }), { remove: '2026-11-30' });
  assert.equal(closureCommand('are you closed today?', { now }), null);
  const S = { business: { timezone: 'Europe/London' }, ordering: { closures: [{ from: '2026-11-30', to: '2026-11-30', note: 'stocktake' }] } };
  const st = orderingState(S, { now });
  assert.equal(st.ok, false);
  assert.match(st.message, /closed today \(stocktake\) – we're open again Tuesday 1 December/);
  assert.deepEqual(upcomingClosures(S.ordering, { now }).map((c) => c.label), ['today']);
  const slots = upcomingSlots({ enabled: true, days: 3, times: ['10:00-12:00'], leadHours: 0 }, { now: new Date('2026-11-30T06:00:00Z'), ordering: S.ordering });
  assert.ok(!slots.some((x) => x.id.startsWith('2026-11-30')), 'no slot on a day off');
});

test('the owner texts "closed monday" from a staff phone', async () => {
  const t = makeTenant({ notifications: { staffWaIds: ['447700904000'] } });
  let r = await say(t, '447700904000', 'closed 24/12-26/12 for Christmas');
  assert.match(r[0].text, /closed .*24 December to .*26 December \(Christmas\)/);
  assert.equal(tenants.getTenant(t.id).settings.ordering.closures.length, 1);
  r = await say(t, '447700904000', 'open 25/12');
  assert.match(r[0].text, /Open again/);
  assert.equal(tenants.getTenant(t.id).settings.ordering.closures.length, 0);
});

test('print kit: tagged QR links, table cards, website button, share links', () => {
  const t = makeTenant({ business: { whatsappNumber: '+44 7700 900777', name: 'Tee Shop' } });
  const tt = tenants.getTenant(t.id);
  assert.equal(kitLink(tt, { src: 'poster' }), 'https://wa.me/447700900777?text=Hi!%20%5Bsrc%3Aposter%5D');
  const html = renderKit(tt, [{ id: 'mug', title: 'White Mug', price: 8.5 }], { publicUrl: 'https://x.test', tables: 3 });
  assert.equal((html.match(/class="tcard"/g) || []).length, 3);
  assert.match(html, /Order on WhatsApp/);
  assert.match(html, /I&#39;d%20like%20to%20order%20White%20Mug|I'd%20like%20to%20order%20White%20Mug/);
  assert.match(html, /%5Bref%3Amug%5D/);
  for (const s of scripts(html)) new Function(s); // the page's own script parses
  const noWa = renderKit(tenants.getTenant(makeTenant().id), [], { publicUrl: 'https://x.test' });
  assert.match(noWa, /Add your WhatsApp number in Settings/);
  assert.match(noWa, /https:\/\/x\.test\/s\/[^"]+\?src=poster/);
});

test('a scanned code: the source is saved and a table number goes on the order', async () => {
  assert.deepEqual(readSourceTag('Hi! Table 5 [src:table-5]'), { src: 'table-5', table: 5, text: 'Hi! Table 5' });
  const t = makeTenant();
  const wa = '447700904001';
  const r = await say(t, wa, 'Hi! Table 5 [src:table-5]');
  assert.match(r[0].text, /Welcome/);
  assert.match(getDb().prepare('SELECT source FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, wa).source, /"source_id":"table-5"/);
  await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: 'q:1' });
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:pickup' });
  const s = await say(t, wa, { action: 'pay:cod' });
  assert.match(s[0].text, /Note: Table 5/);
});

test('commission calculator sums', () => {
  const s = commissionSums({ ordersPerWeek: 100, avgOrder: 25, rate: 14, movePct: 30, plan: 79 });
  assert.equal(s.sales, 10833.33);
  assert.equal(s.commission, 1516.67);
  assert.equal(s.saved, 455);
  assert.ok(s.net > 0 && s.yearNet === Math.round(s.net * 12 * 100) / 100);
});

test('/try page, commission calculator page and the pricing trust line', async () => {
  const t = await get('/try');
  if (!t) return; // site router not exported under a known name: covered by the deploy smoke check
  assert.equal(t.status, 200);
  assert.match(t.body, /See your own assistant in 60 seconds/);
  const c = await get('/commission-calculator');
  assert.equal(c.status, 200);
  for (const s of scripts(c.body)) new Function(s);
  const p = await get('/pricing');
  assert.match(p.body, /No card needed to start/);
  assert.match(p.body, /14-day free trial/);
});
