// Requests on single items ("no onions"): typed as "note …", shown in the basket and carried on the line's title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say } = await import('./helpers.js');
const { addToCart, setItemNote, formatCart } = await import('../src/bot/cart.js');

const texts = (r) => r.map((m) => m.text || '').join('\n');

test('setItemNote: shown in the title, a different request is a different line, "none" clears it', () => {
  const cart = [];
  addToCart(cart, { productId: 'b', title: 'Burger', price: 6 });
  assert.equal(setItemNote(cart, 0, '  no   onions ').title, 'Burger (📝 no onions)');
  addToCart(cart, { productId: 'b', title: 'Burger', price: 6 });
  assert.equal(cart.length, 2, 'a plain burger is not merged into the "no onions" one');
  assert.match(formatCart(cart, '£'), /1\. Burger \(📝 no onions\) × 1[\s\S]*2\. Burger × 1/);
  setItemNote(cart, 0, 'well done');
  assert.equal(cart[0].title, 'Burger (📝 well done)', 'changing the note keeps the real name');
  setItemNote(cart, 0, 'none');
  assert.equal(cart[0].title, 'Burger');
  assert.equal(cart[0].note, undefined);
  assert.equal(setItemNote(cart, 9, 'x'), null);
});

test('in the chat: hint once, "note …" goes on the last item, "note 1 …" on item 1, and it shows in the cart', async () => {
  const t = makeTenant();
  const wa = '447700931001';
  await say(t, wa, { action: 'v:mug|mug' });
  let r = await say(t, wa, { action: 'q:1' });
  assert.match(texts(r), /Just type \*note\*/);
  await say(t, wa, { action: 'v:tee|tee-l' });
  r = await say(t, wa, { action: 'q:1' });
  assert.doesNotMatch(texts(r), /Just type \*note\*/, 'only told once');
  r = await say(t, wa, 'note: gift wrap please');
  assert.match(texts(r), /Got it – \*Classic Tee \(Large\)\*: gift wrap please/);
  r = await say(t, wa, 'note 1 no logo');
  assert.match(texts(r), /White Mug: no logo|\*White Mug\*: no logo/);
  r = await say(t, wa, 'cart');
  assert.match(texts(r), /White Mug \(📝 no logo\)/);
  assert.match(texts(r), /\(📝 gift wrap please\)/);
  r = await say(t, wa, 'note 7 hello');
  assert.match(texts(r), /no item 7/);
});

test('switched off: "note" is just a message', async () => {
  const t = makeTenant({ ordering: { itemNotes: false } });
  const wa = '447700931002';
  await say(t, wa, { action: 'v:mug|mug' });
  const r = await say(t, wa, { action: 'q:1' });
  assert.doesNotMatch(texts(r), /type \*note\*/);
  const r2 = await say(t, wa, 'note no logo');
  assert.doesNotMatch(texts(r2), /Got it –/);
});
