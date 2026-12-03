// Fixes from the Grok test run (3 Dec 2026): basket changes in plain words, names, slang, cancel wording, the shop's clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say } = await import('./helpers.js');
const { getConversation } = await import('../src/bot/state.js');
const { cartEditIn, cartLineFor, FAKE_CART_CHANGE } = await import('../src/bot/engine.js');
const { cleanName, contactIn } = await import('../src/closer.js');
const { nowNote } = await import('../src/ai/direct.js');

const pizzeria = () => makeTenant({ store: { manual: { categories: [{ id: 'p', title: 'Pizzas' }], products: [
  { id: 'pepperoni', title: 'Pepperoni pizza', price: 11, category: 'p' },
  { id: 'coke', title: 'Coke', price: 2, category: 'p' },
  { id: 'chips', title: 'Chips', price: 3, category: 'p' },
] } } });
const cartOf = (t, who) => getConversation(t.id, who).cart.map((i) => `${i.productId}×${i.quantity}`).join(',');

test('plain-words basket changes really change the basket (the one checkout uses)', async () => {
  const t = pizzeria();
  const who = '447700933001';
  for (const [id, q] of [['pepperoni', 2], ['coke', 2], ['chips', 1]]) { await say(t, who, { action: `v:${id}|${id}` }); await say(t, who, { action: `q:${q}` }); }
  assert.equal(cartOf(t, who), 'pepperoni×2,coke×2,chips×1');
  let r = await say(t, who, 'make the pepperoni just 1');
  assert.equal(cartOf(t, who), 'pepperoni×1,coke×2,chips×1');
  assert.match(r[0].text, /Pepperoni pizza\* × 1 now/);
  r = await say(t, who, 'remove the coke please');
  assert.equal(cartOf(t, who), 'pepperoni×1,chips×1');
  assert.match(r[0].text, /Removed \*Coke\*/);
  assert.match(r[0].text, /Subtotal: £14\.00/);
  await say(t, who, 'change item 2 to 3');
  assert.equal(cartOf(t, who), 'pepperoni×1,chips×3');
  await say(t, who, 'take the chips off');
  assert.equal(cartOf(t, who), 'pepperoni×1');
});

test('basket wording: what counts and what does not', () => {
  const cart = [{ productId: 'r', title: 'Rhino Racing Shark Lower Arm Set', quantity: 1 }, { productId: 'd', title: 'TOPLINE Resin Gear Differential Unit', quantity: 2 }, { productId: 'c', title: 'Coke', quantity: 2 }];
  assert.deepEqual(cartEditIn(cart, 'remove the Rhino arms please'), { index: 0, qty: 0 });
  assert.deepEqual(cartEditIn(cart, 'delete 1 coke from my basket'), { index: 2, qty: 1 });
  assert.deepEqual(cartEditIn(cart, 'only 1 differential'), { index: 1, qty: 1 });
  assert.deepEqual(cartEditIn(cart, 'set the coke quantity to 4'), { index: 2, qty: 4 });
  assert.equal(cartEditIn(cart, 'table for 2'), null);
  assert.equal(cartEditIn(cart, 'coke for 2'), null, '"for 2" is people, not a quantity');
  assert.equal(cartEditIn(cart, 'remove the pizza'), null, 'not in the basket → left to the normal answers');
  assert.equal(cartEditIn(cart, 'I want 2'), null);
  assert.equal(cartEditIn([], 'remove the coke'), null);
  assert.equal(cartLineFor(cart, 'item 3'), 2);
  assert.ok(FAKE_CART_CHANGE.test("I've removed the Rhino arms. Subtotal: £44.99"));
  assert.ok(!FAKE_CART_CHANGE.test('The Rhino arms are £49.99.'));
});

test('names: no "Thanks, For!" and no "ok thanks. Grok Test 03"', () => {
  assert.equal(cleanName('ok thanks. Grok Test 03'), 'Grok Test 03');
  assert.equal(cleanName('my name is Sam'), 'Sam');
  assert.equal(cleanName("it's for 2 people in January"), '');
  assert.equal(cleanName('Yes please, Priya Shah'), 'Priya Shah');
  assert.equal(contactIn("my email is groktest02@example.com - and it's for 2 people in January").name, '');
  assert.equal(contactIn('Sam Test 07700 900123').name, 'Sam Test');
  assert.equal(contactIn('Grok Test 04, 07700 900104, groktest04@example.com').name, 'Grok Test 04');
});

test('"hw much 4 a track day m8" is a question, not order "m8"', async () => {
  const t = makeTenant();
  const r = await say(t, '447700933002', 'hw much 4 a track day m8');
  assert.ok(!r.some((m) => /couldn.t find order/i.test(m.text || '')), JSON.stringify(r));
});

test('cancel says what was cancelled', async () => {
  const t = makeTenant();
  const r = await say(t, '447700933003', 'cancel');
  assert.ok(!/cart is still saved/.test(r[0].text), 'an empty basket is not "still saved"');
});

test("the AI is told the shop's own date and time", () => {
  const s = nowNote({ business: { timezone: 'Europe/London' } }, new Date('2026-12-03T10:30:00Z'));
  assert.match(s, /Thursday,? 3 December 2026.*10:30.*Europe\/London/);
  assert.match(nowNote({ business: { timezone: 'Asia/Dubai' } }, new Date('2026-12-03T10:30:00Z')), /14:30/);
});

test('"are you open now?" is worked out in code from the hours on the shop\'s pages', async () => {
  const { shopOpenStatus } = await import('../src/ai/direct.js');
  const { hoursFromText } = await import('../src/hours.js');
  const thu1231 = new Date('2026-12-03T12:31:00Z');
  const S = { business: { timezone: 'Europe/London' } };
  const rc = shopOpenStatus(S, [{ text: 'Opening hours: Tuesday – Friday, 10:00 – 17:00. Saturday 10:00 – 16:00' }], thu1231);
  assert.deepEqual(rc, { open: true, until: '5pm', next: '' });
  const pizza = shopOpenStatus(S, [{ text: 'We are open Tuesday to Sunday, 5pm to 10pm.' }], thu1231);
  assert.deepEqual(pizza, { open: false, until: '', next: 'today at 5pm' });
  assert.equal(shopOpenStatus(S, [{ text: '12 month warranty on all cars' }], thu1231), null);
  // hours only in the owner's "About the shop" (no pages found anything) – the live pizzeria
  const owner = { ...S, ai: { about: 'A family pizza takeaway in London. Open Tuesday to Sunday, 5pm to 10pm, closed Mondays.' } };
  assert.deepEqual(shopOpenStatus(owner, [], thu1231), { open: false, until: '', next: 'today at 5pm' });
  assert.equal(shopOpenStatus(S, [{ text: 'Track day: Saturday 9:00 – 17:00, £149' }], thu1231), null, 'times not about opening are left alone');
  assert.ok(hoursFromText('Mon–Fri 9am–5:30pm; Sat 10–2')[6]);
  const note = nowNote(S, thu1231, pizza);
  assert.match(note, /CLOSED right now and opens again today at 5pm/);
  assert.match(nowNote(S, thu1231, rc), /OPEN right now, until 5pm today/);
  // the time guard knows the clock we gave the AI, so "it's 12:31 now" is not cut as an invented time
  const { guardTimes } = await import('../src/verified.js');
  assert.deepEqual(guardTimes("We're closed right now (it's 12:31). We open at 5pm.", [{ text: 'Tuesday to Sunday, 5pm to 10pm' }], { extra: note }).blocked, []);
});

test('models: Managed shops can get the better model; Claude never "thinks" away the reply', async () => {
  const { replyModel, noThinking } = await import('../src/ai/direct.js');
  const { config } = await import('../src/config.js');
  const before = config.aiModelPremium;
  config.aiModelPremium = 'anthropic/claude-sonnet-5.5';
  try {
    assert.equal(replyModel({ plan: 'pro', settings: {} }), 'anthropic/claude-sonnet-5.5');
    assert.equal(replyModel({ plan: 'growth', settings: {} }), undefined, 'others use the default model');
    assert.equal(replyModel({ plan: 'pro', settings: { ai: { directModel: 'x/y' } } }), 'x/y', "a shop's own choice wins");
  } finally { config.aiModelPremium = before; }
  assert.deepEqual(noThinking('anthropic/claude-haiku-5.5'), { reasoning: { enabled: false } });
  assert.deepEqual(noThinking('openai/gpt-4o-mini'), {});
});
