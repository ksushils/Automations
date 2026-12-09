import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids, tenants } from './helpers.js';
import { hoursFromText, openStatus } from '../src/hours.js';
import { listChatLeads } from '../src/leads.js';
import { getConversation } from '../src/bot/state.js';
import { takesBookings } from '../src/bookings.js';
import { toolsFor } from '../src/ai/storeTools.js';
import { buildPrompt, buildAgentPrompt } from '../src/dify/provision.js';

// Improvement round 4 – the rest of the Grok QA run of Dec 2026
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');

test('opening hours written as a table, a list of days or "every day" cover every day, not just the last one', () => {
  const tuesdayNoon = new Date('2026-12-08T12:00:00Z');
  const table = 'OPENING HOURS Monday: Tuesday: Wednesday: Thursday: Friday: Saturday: Sunday: ' + Array(7).fill('17:00 &#8211; 23:00').join(' ');
  for (const s of [table, 'Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday 5pm - 11pm', 'Open every day 5pm–11pm']) {
    const h = hoursFromText(s);
    assert.equal(Object.keys(h).length, 7, s);
    assert.equal(openStatus(h, 'Europe/London', tuesdayNoon).next, 'today at 5pm', s);
  }
  const mixed = hoursFromText('Mon-Thu, Sun: 5pm-11pm; Fri & Sat 5pm-midnight');
  assert.deepEqual(mixed[5], [[1020, 1439]]);
  assert.deepEqual(mixed[0], [[1020, 1380]]);
  assert.deepEqual(hoursFromText('Mon-Fri 9-5, Sat 10-4')[6], [[600, 960]], 'the old forms still work');
  assert.deepEqual(hoursFromText('Sunday 5pm-11pm'), { 0: [[1020, 1380]] });
});

test('a phone number typed while ordering is not a call-back request; one typed on its own still is', async () => {
  const t = makeTenant();
  await say(t, '447700940001', 'cash on delivery, phone 07700 900125');
  await say(t, 'web:round4SessionAAAAAAA1', 'Grok Test, 1 Test Street, London SW1A 1AA, phone 07700 900123, test@example.com');
  assert.equal(listChatLeads(t.id).length, 0);
  const r = await say(t, 'web:round4SessionAAAAAAA2', 'Sam Test 07700 900124');
  assert.equal(listChatLeads(t.id).length, 1);
  assert.doesNotMatch(textOf(r), /within one working day/, 'no time promised unless the shop sets one');
});

test('a question while choosing extras leaves the step; a topping name still picks it', async () => {
  const t = makeTenant({ ordering: { extras: [{ name: 'Crust', min: 1, max: 1, options: ['Thin', 'Deep pan'], products: ['mug'] }] } });
  const wa = '447700940002';
  await say(t, wa, { action: 'v:mug|mug' });
  assert.equal(getConversation(t.id, wa).state, 'choosing_extras');
  let r = await say(t, wa, 'who won the football last night?');
  assert.doesNotMatch(textOf(r), /didn't catch that/);
  assert.notEqual(getConversation(t.id, wa).state, 'choosing_extras');
  await say(t, wa, { action: 'v:mug|mug' });
  r = await say(t, wa, 'deep pan');
  assert.ok(ids(r).some((x) => x.startsWith('q:1|')), 'typed choice still works');
});

test('a takeaway that never mentions bookings: no "I\'ll pass your request" for a table', async () => {
  const t = makeTenant({ ai: { about: 'Pizza takeaway in London. Delivery and collection.', faq: 'Open Tue–Sun 5pm–10pm.' } });
  assert.equal(takesBookings(tenants.getTenant(t.id).settings), false);
  const r = await say(t, '447700940003', 'Can I book a table Saturday at 10?');
  assert.doesNotMatch(JSON.stringify(r), /pass your request/);
  assert.match(buildPrompt(tenants.getTenant(t.id)), /Nothing in the business's settings says it takes bookings/);
  const salon = makeTenant({ ai: { about: 'Hair salon – book an appointment with us.' } });
  assert.equal(takesBookings(tenants.getTenant(salon.id).settings), true);
});

test('no payment-link tool or offer for a shop that can\'t take card payments online', () => {
  const t = makeTenant();
  const names = (S) => toolsFor(S).map((d) => d.function.name);
  assert.ok(!names(tenants.getTenant(t.id).settings).includes('send_payment_link'));
  assert.match(buildAgentPrompt(tenants.getTenant(t.id)), /can't send payment links/);
  tenants.updateTenantSettings(t.id, { payments: { stripe: { secretKey: 'sk_test_x' } } });
  assert.ok(names(tenants.getTenant(t.id).settings).includes('send_payment_link'));
  assert.match(buildAgentPrompt(tenants.getTenant(t.id)), /send_payment_link: a pay link/);
});

test('"how do I book?" with only a call-back to offer is answered, not met with a canned "pick how to go ahead"', async () => {
  const t = makeTenant({ store: { type: 'none' } });
  const r = await say(t, '447700940004', 'how do I book?');
  assert.doesNotMatch(textOf(r), /Pick how you'd like to go ahead/);
});

test('the model\'s own working-out before the reply is dropped; a normal reply is untouched', async () => {
  const { stripNarration } = await import('../src/ai/direct.js');
  const leaked = "The customer has given a phone number and payment preference, but there's no order in the cart yet and no items chosen. I can't see anything to check out, so I'll ask what they'd like to order.\n\nThanks for the details! 🍕 Your cart is currently empty – what would you like?";
  assert.equal(stripNarration(leaked), 'Thanks for the details! 🍕 Your cart is currently empty – what would you like?');
  assert.equal(stripNarration("Let me check that.\n\nWe deliver to SW1 for £3.50."), 'We deliver to SW1 for £3.50.');
  for (const ok of ['The customer service team is here 9–5.\n\nAnything else?', 'Yes, we deliver to SW1.', 'The customer has given a phone number.']) assert.equal(stripNarration(ok), ok);
});
