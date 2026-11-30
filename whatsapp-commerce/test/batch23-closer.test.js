// Batch 23 (round-5 site tests, 30 new sites): turning keen chats into leads and sales, and reading more websites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { contactIn, WANTS_TO_PROCEED, THINKING, proceedButtons, boughtTogether } = await import('../src/closer.js');
const { embeddedText, htmlToText, siteBase, pageLinks, listDocs } = await import('../src/knowledge.js');
const { demoFromText } = await import('../src/instantDemo.js');

test('details typed into the chat are recognised (and questions are not)', () => {
  assert.deepEqual(contactIn('My name is Sam Test, 07700 900123'), { name: 'Sam Test', phone: '07700 900123', email: '' });
  assert.deepEqual(contactIn('sam test 07700900123'), { name: '', phone: '07700900123', email: '' }, 'no capitals: the number still counts');
  assert.equal(contactIn('Sam Test, +44 7700 900123').name, 'Sam Test');
  assert.equal(contactIn("I'm Priya, priya@example.com").email, 'priya@example.com');
  assert.equal(contactIn("I'm Priya, priya@example.com").name, 'Priya');
  assert.equal(contactIn('Is 01223 516767 your number?'), null, 'a question');
  assert.equal(contactIn('hello there'), null);
});

test('going ahead / thinking it over are recognised', () => {
  for (const s of ['OK I want to go ahead – what do I do now?', "I'll take it", 'How do I book?', 'sign me up', "let's do it"]) assert.ok(WANTS_TO_PROCEED.test(s), s);
  for (const s of ["I'll think about it", 'maybe later', 'need to check with my wife', "I'll let you know"]) assert.ok(THINKING.test(s), s);
  assert.ok(!WANTS_TO_PROCEED.test('What are your opening hours?'));
  assert.deepEqual(proceedButtons({ bookings: true, quotes: true }, 'Haircut').map((b) => b.id), ['book', 'quote', 'lead:call:Haircut']);
  assert.deepEqual(proceedButtons({ cart: true, shop: true }).map((b) => b.id), ['checkout', 'lead:call:general']);
});

test('the closer in a chat: details → a lead the team is told about; go ahead → real next steps; thinking → options', async () => {
  const t = makeTenant();
  const web = 'web:closer1';
  let r = await say(t, web, 'My name is Sam Test, 07700 900123');
  assert.match(r.map((m) => m.text).join(' '), /Thanks, Sam Test/);
  const lead = getDb().prepare('SELECT * FROM chat_leads WHERE tenant_id = ? AND wa_id = ?').get(t.id, web);
  assert.equal(lead.name, 'Sam Test');
  assert.equal(lead.phone, '07700900123');
  r = await say(t, web, 'OK I want to go ahead – what do I do now?');
  assert.match(r[0].text, /Pick how you'd like to go ahead/);
  assert.deepEqual(ids(r), ['browse', 'lead:call:general']);
  r = await say(t, web, "I'll think about it");
  assert.match(r[0].text, /no rush/);
  assert.ok(ids(r).some((i) => i.startsWith('lead:email:')));
});

test('one add-on, only from what customers really buy together', async () => {
  const t = makeTenant();
  const add = (items) => getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, 'x', 'completed', 'paid', 'cod', 'pickup', ?, 10, 'GBP')").run(t.id, JSON.stringify(items.map((productId) => ({ productId, quantity: 1 }))));
  assert.equal(boughtTogether(getDb(), t.id, ['tee']), null, 'no history: no suggestion');
  add(['tee', 'mug']); add(['tee', 'mug']); add(['mug']);
  assert.equal(boughtTogether(getDb(), t.id, ['tee']), 'mug');
  const r = await say(t, '447700903001', { action: 'v:tee|tee-s' }).then(() => say(t, '447700903001', { action: 'q:1' }));
  assert.match(r[0].text, /Customers often add \*White Mug\* \(£8\.50\)/);
  assert.deepEqual(ids(r), ['checkout', 'p:mug', 'cart']);
});

test('pages built by JavaScript: text from structured data, Next.js data and window state objects', () => {
  const html = `<html><head><meta name="description" content="Slow fermented sourdough made by hand in Edinburgh">
    <script type="application/ld+json">{"@type":"Bakery","name":"Twelve Loaves","telephone":"0131 555 0100","openingHours":"Tu-Sa 08:00-15:00","address":{"streetAddress":"1 Leith Walk","postalCode":"EH6 8AA"}}</script>
    <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"intro":"Everything is shaped by hand by our bakers.","slug":"home","products":[{"name":"Country Sourdough","price":"5.50"},{"name":"Cardamom Bun","price":3.2}]}}}</script>
    <script>window.__BOOTSTRAP_STATE__ = {"site":{"title":"Order Online","items":[{"name":"Sausage Roll","price":{"regular_high":3.75}}],"logo":"logo.png","cssClass":"x"}};</script>
    </head><body><div id="root"></div></body></html>`;
  const t = embeddedText(html);
  for (const s of ['Slow fermented sourdough made by hand in Edinburgh', 'Twelve Loaves', '0131 555 0100', 'Tu-Sa 08:00-15:00', 'Everything is shaped by hand by our bakers.', 'Country Sourdough – 5.50', 'Cardamom Bun – 3.20', 'Sausage Roll – 3.75']) assert.ok(t.includes(s), `has: ${s}\n${t}`);
  assert.ok(!/logo\.png|home\b/.test(t));
  assert.ok(htmlToText(html).text.includes('Country Sourdough'), 'htmlToText uses it when the page has no visible text');
});

test('<main> with only part of the page: the whole body is read', () => {
  const body = 'Traditional and modern barbering in Totnes. Skin fades £22, beard trims £12, kids cuts £15. Walk-ins welcome Tuesday to Saturday. '.repeat(5);
  const r = htmlToText(`<html><body><main><h1>Welcome</h1></main><div class="wix-section"><p>${body}</p></div></body></html>`);
  assert.match(r.text, /Skin fades £22/);
});

test('sites under a path on a shared host (Google Sites, Wix free sites) keep their path', () => {
  assert.equal(siteBase('https://sites.google.com/view/chris-deller-driver-training/home'), 'https://sites.google.com/view/chris-deller-driver-training');
  assert.equal(siteBase('jo123.wixsite.com/my-salon/about'), 'https://jo123.wixsite.com/my-salon');
  assert.equal(siteBase('https://www.example.co.uk/about'), 'https://www.example.co.uk');
  assert.deepEqual(pageLinks('<a href="/view/cd/prices">Prices</a><a href="/view/other/x">x</a>', 'https://sites.google.com/view/cd'), ['/view/cd/prices', '/view/other/x']);
});

test('a website that can\'t be read: the visitor pastes their details and gets their assistant', async () => {
  const { tenant } = tenants.createTenant({ name: 'blocked.example', plan: 'starter' });
  const token = 'tok-needs-text-1';
  getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(`idemo_state:${token}`, JSON.stringify({ status: 'needs_text', name: 'Blocked Bakery', tenantId: tenant.id, site: { origin: 'https://blocked.example' } }));
  await assert.rejects(demoFromText(token, { text: 'too short' }), /paste a few lines/);
  assert.equal(await demoFromText(token, { text: 'Family bakery in Leith. Sourdough £4.50, croissants £2.20. Open Tuesday to Saturday 8am to 3pm. Order for collection by phone.' }), true);
  assert.ok(listDocs(tenant.id).some((d) => d.name === 'About the business (from the owner)'));
  await assert.rejects(demoFromText('no-such-token', { text: 'x'.repeat(100) }), /expired/);
});
