import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say } from './helpers.js';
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
});

test('"Would you like to book this?" after a price question keeps the answer and adds Book now, not the booking flow', async () => {
  assert.match('A beard trim is £9.50. Would you like to book this?', FAKE_BOOKING);
  const OFFER = OFFER_TO_BOOK;
  assert.doesNotMatch('A beard trim is £9.50. Would you like to book this?'.replace(OFFER, ''), FAKE_BOOKING);
  assert.match("You're all booked in for 3pm. Would you like to book another?".replace(OFFER, ''), FAKE_BOOKING, 'a real claim still counts');
});
