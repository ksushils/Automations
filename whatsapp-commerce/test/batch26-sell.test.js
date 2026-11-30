// Batch 26: logged-in customers greeted by name (signed identity for order look-ups) and the assistant suggesting
// one real thing to buy or book after it answers a question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, tenants, engine } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { createApp } = await import('../src/server.js');
const { getStore } = await import('../src/stores/index.js');
const { cleanWho, isVerified, signFor, applyWho, loginHello, orderProof, shopifySnippet, identityKey } = await import('../src/identity.js');
const { promoMoment, pickPromo, promoteAfterAnswer, bestSellers } = await import('../src/promote.js');
const { wordpressPlugin } = await import('../src/install.js');
const { getConversation } = await import('../src/bot/state.js');

const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');

test('identity: tidy what the page sends; only a signed email or id counts as verified', () => {
  assert.equal(cleanWho(null), null);
  assert.equal(cleanWho({ name: 'Guest' }), null, '"Guest" is not a name');
  assert.equal(cleanWho({ name: '{{ customer.first_name }}' }), null, 'an unrendered template is not a name');
  assert.deepEqual(cleanWho({ name: ' Priya  Shah ', email: 'PRIYA@Example.com' }), { name: 'Priya Shah', email: 'priya@example.com', id: '', sig: '' });
  const t = makeTenant();
  const sig = signFor(t.id, 'priya@example.com');
  assert.equal(isVerified(t.id, cleanWho({ email: 'Priya@example.com', sig })), true);
  assert.equal(isVerified(t.id, cleanWho({ email: 'someone@else.com', sig })), false, 'a signature only fits its own email');
  assert.equal(isVerified(t.id, cleanWho({ email: 'priya@example.com' })), false);
  const other = makeTenant();
  assert.equal(isVerified(other.id, cleanWho({ email: 'priya@example.com', sig })), false, "another shop's key");
  assert.notEqual(identityKey(t.id), identityKey(other.id));
  assert.equal(loginHello({ name: 'priya shah' }, 'Corner Café'), '👋 Hi Priya, welcome back to Corner Café! How can I help today?');
  assert.equal(loginHello({ name: '' }, 'x'), null);
});

test('identity: an unsigned name only fills a blank; a signed login sets the name, the email and the order proof', () => {
  const t = makeTenant();
  const conv = getConversation(t.id, 'web:abc1');
  applyWho(t.id, 'web:abc1', conv, { name: 'Sam' });
  const row = () => ({ ...getDb().prepare('SELECT name, email FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, 'web:abc1') });
  assert.equal(row().name, 'Sam');
  assert.equal(orderProof(conv), null, 'no signature: no order look-ups');
  applyWho(t.id, 'web:abc1', conv, { name: 'Mallory', email: 'mal@example.com' });
  assert.equal(row().name, 'Sam', 'an unsigned name never overwrites one we have');
  assert.equal(row().email, null, 'an unsigned email is never saved');
  applyWho(t.id, 'web:abc1', conv, { name: 'Samira', email: 'sam@example.com', sig: signFor(t.id, 'sam@example.com') });
  assert.deepEqual(row(), { name: 'Samira', email: 'sam@example.com' });
  assert.equal(orderProof(conv), 'sam@example.com');
});

test('website chat: a logged-in visitor is greeted by name; the demo ignores it', async () => {
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = makeTenant({ business: { name: 'Corner Café' } });
    const r = await fetch(`${base}/chat/${t.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'webSessionLOGIN0001', actionId: 'open', who: { name: 'Priya', email: 'priya@example.com', sig: signFor(t.id, 'priya@example.com') } }) }).then((x) => x.json());
    assert.match(textOf(r.replies), /Hi Priya, welcome back to Corner Café/);
    const js = await fetch(`${base}/chat-widget/${t.id}.js`).then((x) => x.text());
    assert.match(js, /KaratIT/);
    assert.match(js, /who:WHO\|\|undefined/);
  } finally { server.close(); }
});

test('engine: the hello by name only when we know it; otherwise the normal greeting', async () => {
  const t = makeTenant({ webchat: { opener: { text: 'Hi! Need a hand?' } } });
  const sent = [];
  await engine.handleInbound(tenants.getTenant(t.id), { waId: 'web:nobody01', kind: 'action', id: 'open' }, async (to, m) => sent.push(m));
  assert.doesNotMatch(textOf(sent), /welcome back/);
});

test('install: the WordPress plugin signs the logged-in user; the Shopify snippet uses hmac_sha256', () => {
  const t = makeTenant();
  const zip = wordpressPlugin(tenants.getTenant(t.id)).toString('latin1');
  assert.match(zip, /is_user_logged_in\(\)/);
  assert.match(zip, /hash_hmac\('sha256', \$email/);
  assert.ok(zip.includes(identityKey(t.id)));
  const sn = shopifySnippet(t.id);
  assert.match(sn, /\{% if customer %\}/);
  assert.match(sn, /hmac_sha256: "[a-f0-9]{40}"/);
});

test('promote: the right moment – not the first answer, not after a complaint, spaced out, at most twice', () => {
  const t = makeTenant();
  const S = tenants.getTenant(t.id).settings;
  const conv = { data: {}, cart: [] };
  assert.equal(promoMoment(conv, S, { text: 'what time do you open?' }), false, 'first answer: no');
  assert.equal(promoMoment(conv, S, { text: 'do you deliver?' }), true);
  conv.data.promo.n = 1; conv.data.promo.at = conv.data.promo.turns;
  assert.equal(promoMoment(conv, S, { text: 'and on Sundays?' }), false, 'too soon after the last one');
  assert.equal(promoMoment(conv, S, { text: 'ok' }), false);
  assert.equal(promoMoment(conv, S, { text: 'my order arrived damaged' }), false, 'never after a complaint');
  assert.equal(promoMoment(conv, S, { text: 'thanks' }), true);
  assert.equal(promoMoment({ ...conv, cart: [{ productId: 'mug' }] }, S, { text: 'thanks' }), false, 'basket already has something');
  conv.data.promo.n = 2;
  assert.equal(promoMoment(conv, S, { text: 'thanks' }), false, 'at most twice a chat');
  const off = makeTenant({ promote: { enabled: false } });
  const c2 = { data: { promo: { turns: 5, n: 0, at: -99, ids: [] } }, cart: [] };
  assert.equal(promoMoment(c2, tenants.getTenant(off.id).settings, { text: 'hi' }), false, 'owner switched it off');
});

test('promote: owner picks first, then best sellers from real orders, then bookings, then the owner offer', async () => {
  const t = makeTenant({ promote: { featured: ['mug'] } });
  const tt = tenants.getTenant(t.id);
  const ctx = { S: tt.settings, tenant: tt, store: getStore(tt), conv: { data: {}, cart: [] } };
  let p = await pickPromo(ctx);
  assert.match(p.msg.text, /Our pick for you: \*White Mug\* – £8\.50/);
  assert.equal(p.msg.buttons[0].id, 'p:mug');
  // best sellers need 2+ real orders
  const t2 = makeTenant();
  const add = (pid) => getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, 'x', 'new', 'paid', 'cod', 'pickup', ?, 15, 'GBP')").run(t2.id, JSON.stringify([{ productId: pid, quantity: 1 }]));
  add('tee');
  assert.deepEqual(bestSellers(getDb(), t2.id), [], 'one order is not a best seller');
  add('tee');
  assert.deepEqual(bestSellers(getDb(), t2.id), ['tee']);
  const tt2 = tenants.getTenant(t2.id);
  const ctx2 = { S: tt2.settings, tenant: tt2, store: getStore(tt2), conv: { data: { promo: { turns: 3, n: 0, at: -99, ids: [] } }, cart: [] } };
  const m = await promoteAfterAnswer(ctx2, { text: 'do you deliver to Leeds?', answer: 'Yes we do!' });
  assert.match(m.text, /Customers love \*Classic Tee\* – £15/);
  assert.equal(await promoteAfterAnswer(ctx2, { text: 'great', answer: 'ok' }), null, 'not again straight away');
  // a bookings business: a service with its price
  const t3 = makeTenant({ store: { type: 'none' }, bookings: { enabled: true, times: ['10:00'], services: [{ name: 'Full valet', minutes: 90, price: 65 }] } });
  const tt3 = tenants.getTenant(t3.id);
  p = await pickPromo({ S: tt3.settings, tenant: tt3, store: getStore(tt3), conv: { data: {}, cart: [] } });
  assert.match(p.msg.text, /\*Full valet\* – £65 \(90 min\)/);
  assert.equal(p.msg.buttons[0].id, 'book');
  // nothing real to suggest → nothing; the owner's offer is used word for word
  const t4 = makeTenant({ store: { type: 'none' } });
  const tt4 = tenants.getTenant(t4.id);
  assert.equal(await pickPromo({ S: tt4.settings, tenant: tt4, store: getStore(tt4), conv: { data: {}, cart: [] } }), null);
  const t5 = makeTenant({ store: { type: 'none' }, promote: { offer: '10% off your first clean this month' } });
  const tt5 = tenants.getTenant(t5.id);
  p = await pickPromo({ S: tt5.settings, tenant: tt5, store: getStore(tt5), conv: { data: {}, cart: [] } });
  assert.equal(p.msg.text, '🎁 10% off your first clean this month');
  assert.equal(p.msg.buttons[0].id, 'lead:call:offer');
});

test('promote: the product they are looking at on the website comes first', async () => {
  const t = makeTenant({ promote: { featured: ['mug'] } });
  const tt = tenants.getTenant(t.id);
  const ctx = { S: tt.settings, tenant: tt, store: getStore(tt), conv: { data: { page: { url: 'https://x.test/p/tee', product: { name: 'Classic Tee' } } }, cart: [] } };
  const p = await pickPromo(ctx);
  assert.match(p.msg.text, /Still thinking about \*Classic Tee\*/);
});

test('name: used now and then, never a second "Hi Priya!" in one chat', async () => {
  const { tameName } = await import('../src/identity.js');
  const st = {};
  assert.equal(tameName('Hey Priya! A few good places to start: X.', 'Priya Shah', st), 'Hey Priya! A few good places to start: X.');
  assert.equal(tameName('Hi Priya! 😊 What type of dish?', 'Priya', st), 'What type of dish?');
  assert.equal(tameName('I understand, Priya! Here are cheaper ones.', 'Priya', st), 'I understand! Here are cheaper ones.');
  assert.equal(tameName('That is lovely, Priya! Any ideas?', 'Priya', st), 'That is lovely, Priya! Any ideas?', 'every third reply it may stay');
  assert.equal(tameName('No name here.', '', {}), 'No name here.');
});

test('choice buttons: no other currency, no invented "next Friday"', () => {
  const { groundedChoices } = engine;
  assert.deepEqual(groundedChoices(['$50-$100', '$100-$150', 'Under $50'], { answer: 'What budget do you have in mind?', known: '', sym: '£' }), []);
  assert.deepEqual(groundedChoices(['under £30', '£30-£50'], { answer: 'What budget do you have in mind?', known: '', sym: '£' }), ['under £30', '£30-£50']);
  assert.deepEqual(groundedChoices(['House removal', 'Next Friday', 'Storage'], { answer: 'Are you moving soon?', known: 'house removal storage', sym: '£' }), ['House removal', 'Storage']);
});

test('voucher guard: no gift vouchers the business never mentioned; real ones stay', async () => {
  const { guardVouchers } = await import('../src/verified.js');
  const made = "That's lovely! We don't have specific gifts, but a gift voucher could be a thoughtful choice. Would that suit your mum? 😊 [CHOICES: Yes, a voucher | No, something else]";
  const g = guardVouchers(made, [{ text: 'Adult haircut £24. Skin fade £32.' }]);
  assert.equal(g.blocked, true);
  assert.doesNotMatch(g.answer, /could be a thoughtful|CHOICES|Would that suit/);
  assert.match(g.answer, /can't see gift vouchers in our information/);
  const real = 'Our gift vouchers come in £5, £10 or £20 – a lovely treat!';
  assert.equal(guardVouchers(real, [{ text: 'Gift vouchers available: £5, £10, £20' }]).answer, real);
  assert.equal(guardVouchers('Our cinnamon bun is £3.75.', []).blocked, false);
});

test('price guard keeps a list a list when one item goes', async () => {
  const { guardPrices } = await import('../src/verified.js');
  const out = guardPrices('A few to start: 1. *3-Day* – from £248 pp. 2. *5-Day* – from £999 pp. Which suits?', [{ text: '3-Day tour from £248 pp' }]).answer;
  assert.match(out, /1\. \*3-Day\* – from £248 pp\. Which suits\?/);
  assert.doesNotMatch(out, /2\.|£999/);
});

test('voucher guard: our own booking instructions do not count as the business mentioning vouchers', async () => {
  const { shopFactsOnly } = await import('../src/ai/direct.js');
  const { buildPrompt } = await import('../src/dify/provision.js');
  const t = makeTenant({ store: { type: 'none' } });
  const facts = shopFactsOnly(buildPrompt(tenants.getTenant(t.id)));
  assert.match(facts, /voucher/, 'the bookings fact mentions vouchers…');
  const { guardVouchers } = await import('../src/verified.js');
  const g = guardVouchers('A *gift voucher* could be a lovely treat! Would you like to know more about that?', [], { extra: facts.replace(/buy a voucher|other bookings, vouchers, quotes/gi, '') });
  assert.equal(g.blocked, true, '…but that is our wording, not theirs');
  assert.doesNotMatch(g.answer, /know more about that/);
});
