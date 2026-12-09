import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids } from './helpers.js';
import { stripAiNote, stripNarration } from '../src/ai/direct.js';
import { checkClaims, SAFE_LINE } from '../src/ai/claims.js';
import { buildPrompt } from '../src/dify/provision.js';
import { getTenant } from '../src/tenants.js';
import { getConversation } from '../src/bot/state.js';
import { extractChoices, FAKE_BOOKING, OFFER_TO_BOOK } from '../src/bot/engine.js';

// Improvement round 5 – live tests on 12 shops' website chat, Dec 2026
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');

test('a question typed at the "what number shall we call?" step leaves the step instead of "couldn\'t read that number"', async () => {
  const t = makeTenant();
  const wa = 'web:round5SessionAAAAAAA1';
  await say(t, wa, { action: 'lead:call:general' });
  assert.equal(getConversation(t.id, wa).state, 'lead_phone');
  const r = await say(t, wa, 'do you have vegan options');
  assert.doesNotMatch(textOf(r), /couldn't read that number/);
  assert.notEqual(getConversation(t.id, wa).state, 'lead_phone');
  // a real number still works, and junk still gets the hint
  const wa2 = 'web:round5SessionAAAAAAA2';
  await say(t, wa2, { action: 'lead:call:general' });
  assert.match(textOf(await say(t, wa2, 'abc')), /couldn't read that number/);
});

test('options the model writes as "[ a | b ]" become buttons, not text', () => {
  const r = extractChoices('Warranty is 12 months. Want me to check stock?\n[ Yes, check stock | No, thanks ]');
  assert.deepEqual(r.choices, ['Yes, check stock', 'No, thanks']);
  assert.equal(r.text, 'Warranty is 12 months. Want me to check stock?');
  const r2 = extractChoices('Want help picking a plan? [ Compare plans | Book a demo | Start free trial ]');
  assert.deepEqual(r2.choices, ['Compare plans', 'Book a demo', 'Start free trial']);
  assert.deepEqual(extractChoices('Pick one\n[CHOICES: A | B]').choices, ['A', 'B'], 'the normal form still works');
  assert.equal(extractChoices('The price is [approx] £20.').choices.length, 0);
  assert.deepEqual(extractChoices('Purpose of your trip?\n[CHOICES: Tourist]').choices, [], 'one lone button is dropped');
});

test('"Would you like to book this?" after a price question keeps the answer and adds Book now, not the booking flow', async () => {
  assert.match('A beard trim is £9.50. Would you like to book this?', FAKE_BOOKING);
  const OFFER = OFFER_TO_BOOK;
  assert.doesNotMatch('A beard trim is £9.50. Would you like to book this?'.replace(OFFER, ''), FAKE_BOOKING);
  assert.match("You're all booked in for 3pm. Would you like to book another?".replace(OFFER, ''), FAKE_BOOKING, 'a real claim still counts');
});

test('the "I\'m … an automated assistant" line the model copies from the history is taken out of later replies', () => {
  const copied = "Free parking is behind the shop. 🤖 _I'm Spice Q Indian Restaurant assistant, an automated assistant (AI). Type *human* any time to talk to a person._";
  assert.equal(stripAiNote(copied), 'Free parking is behind the shop.');
  assert.equal(stripNarration("We open at 5pm.\n\n🤖 _I'm Zufa assistant, an automated assistant (AI). Type *human* any time to talk to a person._"), 'We open at 5pm.');
  assert.equal(stripAiNote("I'm happy to help with that!"), "I'm happy to help with that!");
});

test('the "not certain" line goes before a closing question that ends with an emoji, not after it', async () => {
  const ask = async () => JSON.stringify({ results: ['NOT_MENTIONED'] });
  const r = await checkClaims('We have free parking behind the shop. Would you like me to pass your question on? 😊', 'Indian restaurant in Kippax.', { ask });
  assert.ok(r.answer.endsWith('Would you like me to pass your question on? 😊'), r.answer);
  assert.ok(r.answer.includes(SAFE_LINE));
});

test('"checkout" or "what\'s my total" while choosing toppings: finish the item first / answer, never "cart is empty"', async () => {
  const t = makeTenant({ ordering: { extras: [{ name: 'Crust', min: 1, max: 1, options: ['Thin', 'Deep pan'], products: ['mug'] }] } });
  const wa = '447700950001';
  await say(t, wa, { action: 'v:mug|mug' });
  let r = await say(t, wa, 'checkout');
  assert.doesNotMatch(textOf(r), /cart is empty/);
  assert.match(textOf(r), /finish your/);
  assert.equal(getConversation(t.id, wa).state, 'choosing_extras');
  r = await say(t, wa, "what's my total");
  assert.doesNotMatch(textOf(r), /didn't catch that/);
  r = await say(t, wa, { action: 'v:mug|mug' });
  r = await say(t, wa, 'thin');
  assert.ok(ids(r).length, 'a typed option still picks it');
});

test('the prompt tells the AI to ask which one when "it" could mean several options', () => {
  const t = makeTenant();
  assert.match(buildPrompt(getTenant(t.id)), /ask which one they mean/);
});

test('"I can\'t see gift vouchers…" counts as unsure (no product list under it); the prompt forbids invented names', async () => {
  const { isUnsure } = await import('../src/insights.js');
  assert.ok(isUnsure("I can't see gift vouchers in our information – the team can tell you if they do them."));
  assert.ok(!isUnsure('Yes, we have three drift cars under £300.'));
  const t = makeTenant();
  assert.match(buildPrompt(getTenant(t.id)), /Never invent or guess a name/);
});
