// One WhatsApp number for several of the owner's shops: pick the shop (or it's picked from the link), switch shop,
// replies from the host's number but filed under the shop, both sides must agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { processWebhookBody } = await import('../src/whatsapp/webhook.js');
const { createSender } = await import('../src/whatsapp/cloudApi.js');
const { sharedShops, sharedHostFor, publicNumber, helloText, routeShared } = await import('../src/sharedNumber.js');
const { kitLink } = await import('../src/printKit.js');

function setup() {
  const pn = `PN${Math.floor(Math.random() * 1e9)}`;
  const host = makeTenant({ business: { name: 'Karat Racing', whatsappNumber: '447700900999' }, whatsapp: { phoneNumberId: pn, accessToken: 'host-token' } });
  const rc = makeTenant({ business: { name: 'RC Shopper' } });
  const kit = makeTenant({ business: { name: 'RC Kitout' } });
  const notAgreed = makeTenant({ business: { name: 'Someone Else' } });
  tenants.updateTenantSettings(rc.id, { whatsapp: { sharedVia: host.id } });
  tenants.updateTenantSettings(kit.id, { whatsapp: { sharedVia: host.id } });
  tenants.updateTenantSettings(host.id, { shared: { enabled: true, shops: [rc.id, kit.id, notAgreed.id] } });
  return { pn, host: tenants.getTenant(host.id), rc: tenants.getTenant(rc.id), kit: tenants.getTenant(kit.id), notAgreed };
}
async function graph(fn) {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('graph.facebook.com')) sent.push({ url: String(url), auth: opts.headers?.Authorization, body: JSON.parse(opts.body || '{}') });
    return new Response(JSON.stringify({ messages: [{ id: `wamid.o${Math.random()}` }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return sent.filter((s) => s.body.type); // replies, not read receipts
}
let n = 0;
const msg = (S, from, m) => processWebhookBody({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: S.pn }, contacts: [{ wa_id: from, profile: { name: 'Sam' } }], messages: [{ from, id: `wamid.in${++n}`, timestamp: '1760000000', ...m }] } }] }] }, { tenantOverride: tenants.getTenant(S.host.id) });
const text = (S, from, body) => msg(S, from, { type: 'text', text: { body } });
const tap = (S, from, id, title = 'x') => msg(S, from, { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } });
const inbound = (tenantId, wa) => getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'in'").get(tenantId, wa).n;
const outTexts = (tenantId, wa) => getDb().prepare("SELECT body FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'out' ORDER BY id").all(tenantId, wa).map((r) => JSON.parse(r.body).text || '');

test('only shops that agreed are on the number; the host is one of the choices', () => {
  const S = setup();
  assert.deepEqual(sharedShops(S.host).map((t) => t.settings.business.name), ['Karat Racing', 'RC Shopper', 'RC Kitout']);
  assert.equal(sharedHostFor(S.rc).id, S.host.id);
  assert.equal(sharedHostFor(S.notAgreed), null, 'listed by the host but never agreed');
  const pushy = makeTenant({ whatsapp: { sharedVia: S.host.id } });
  assert.equal(sharedHostFor(tenants.getTenant(pushy.id)), null, 'agreed but not listed by the host');
  assert.equal(routeShared(makeTenant(), { waId: '447700932000', kind: 'text', text: 'hi' }), null, 'sharing off: the shop answers as usual');
});

test('a new customer gets the shop picker; a tap links the chat to that shop, which answers from the shared number', async () => {
  const S = setup();
  const wa = '447700932001';
  let sent = await graph(() => text(S, wa, 'hi'));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.interactive.action.buttons.map((b) => b.reply.title), ['Karat Racing', 'RC Shopper', 'RC Kitout']);
  assert.equal(inbound(S.host.id, wa), 1, 'the hello is filed under the number\'s shop');
  sent = await graph(() => tap(S, wa, `shop:${S.rc.id}`, 'RC Shopper'));
  assert.ok(sent.length >= 2);
  assert.ok(sent.every((s) => s.url.includes(`/${S.pn}/messages`) && s.auth === 'Bearer host-token'), 'sent from the shared number');
  assert.match(sent[0].body.text.body, /You're chatting with \*RC Shopper\*.*switch shop/s);
  assert.equal(inbound(S.rc.id, wa), 1, 'filed under RC Shopper');
  assert.ok(outTexts(S.rc.id, wa).length >= 2, 'its replies are in RC Shopper\'s inbox');
  // the next message stays with RC Shopper
  await graph(() => text(S, wa, 'do you have mugs?'));
  assert.equal(inbound(S.rc.id, wa), 2);
  assert.equal(inbound(S.host.id, wa), 1);
});

test('"Hi RC Kitout!" from that shop\'s link goes straight there; "switch shop" asks again', async () => {
  const S = setup();
  const wa = '447700932002';
  let sent = await graph(() => text(S, wa, 'Hi RC Kitout!'));
  assert.match(sent[0].body.text.body, /chatting with \*RC Kitout\*/);
  assert.equal(inbound(S.kit.id, wa), 1);
  sent = await graph(() => text(S, wa, 'switch shop'));
  assert.equal(sent[0].body.type, 'interactive');
  // a later "Hi RC Shopper" moves the chat
  await graph(() => text(S, wa, 'Hello RC Shopper'));
  assert.equal(inbound(S.rc.id, wa), 1);
  // mentioning another shop mid-conversation does NOT move it
  await graph(() => text(S, wa, 'is this the same company as RC Kitout?'));
  assert.equal(inbound(S.rc.id, wa), 2);
});

test('a question before choosing is answered by the shop they then pick', async () => {
  const S = setup();
  const wa = '447700932003';
  await graph(() => text(S, wa, 'Do you sell white mugs?'));
  const before = outTexts(S.kit.id, wa).length;
  await graph(() => tap(S, wa, `shop:${S.kit.id}`));
  const after = outTexts(S.kit.id, wa);
  assert.ok(after.length > before + 1, 'notice + an answer');
  assert.ok(after.some((t) => /mug/i.test(t)), after.join(' / '));
});

test("the shop's links, widget and dashboard replies use the shared number", async () => {
  const S = setup();
  assert.equal(publicNumber(S.rc), '447700900999');
  assert.equal(helloText(S.rc), 'Hi RC Shopper!');
  assert.equal(helloText(S.host), 'Hi Karat Racing!');
  assert.equal(helloText(tenants.getTenant(makeTenant({ business: { name: 'Solo' } }).id)), 'Hi!', 'not sharing: unchanged');
  assert.match(kitLink(S.rc, { src: 'poster' }), /^https:\/\/wa\.me\/447700900999\?text=Hi%20RC%20Shopper!%20%5Bsrc%3Aposter%5D$/);
  const sent = await graph(() => createSender(S.rc)('447700932004', { type: 'text', text: 'Your order is ready' }));
  assert.equal(sent[0].url.includes(`/${S.pn}/messages`), true);
  assert.equal(outTexts(S.rc.id, '447700932004')[0], 'Your order is ready', 'filed under RC Shopper');
});
