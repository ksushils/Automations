// Batch 22, part 2: easier set-up and sales "wow" – menu photo → catalogue, demo on your own WhatsApp, one-screen
// checkout (WhatsApp Flows), missed call → WhatsApp or call-back, no set-up fee on Starter/Growth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { makeTenant, say, ids, tenants, engine } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { menuToCatalogue } = await import('../src/menuImport.js');
const { routeDemo, demoCode, demoPhoneLink, forgetDemo } = await import('../src/demoHost.js');
const { createSender } = await import('../src/whatsapp/cloudApi.js');
const { checkoutFlowJson, flowCheckoutMessage } = await import('../src/flowCheckout.js');
const { handleMissedCall } = await import('../src/missedCall.js');
const { toGraphPayload } = await import('../src/whatsapp/cloudApi.js');

test('menu photo → catalogue: prices as written, sizes as options, no price = left out', () => {
  const out = menuToCatalogue({ items: [
    { category: 'Pizzas', title: 'Margherita', price: '9.50', description: 'Tomato, mozzarella', options: [{ name: '10"', price: '9.50' }, { name: '12"', price: '£11.95' }] },
    { category: 'Pizzas', title: 'Margherita', price: '10' }, // a second one gets its own id
    { category: 'Drinks', title: 'Coke', price: '£1.50' },
    { category: 'Drinks', title: 'Specials board', price: '' },
  ] }, ['coke']);
  assert.equal(out.skipped, 1);
  assert.deepEqual(out.categories, [{ id: 'pizzas', title: 'Pizzas' }, { id: 'drinks', title: 'Drinks' }]);
  assert.deepEqual(out.products.map((p) => [p.id, p.title, p.price]), [['margherita', 'Margherita', 9.5], ['margherita-2', 'Margherita', 10], ['coke-2', 'Coke', 1.5]]);
  assert.deepEqual(out.products[0].variants.map((v) => [v.title, v.price]), [['10"', 9.5], ['12"', 11.95]]);
});

test('demo on your own WhatsApp: "DEMO CODE" links the phone to that demo until "exit demo"', () => {
  const host = makeTenant({ whatsapp: { phoneNumberId: 'PN1', accessToken: 'tok' }, business: { whatsappNumber: '+44 7700 900500' } });
  const demo = makeTenant({ demo: { expiresAt: new Date(Date.now() + 3600000).toISOString(), token: 'tok123' } });
  process.env.DEMO_HOST_TENANT_ID = host.id;
  try {
    const code = demoCode(demo.id);
    assert.match(code, /^[A-Z2-9]{6}$/);
    assert.equal(demoCode(demo.id), code, 'same code each time');
    assert.equal(demoPhoneLink(demo.id), `https://wa.me/447700900500?text=DEMO%20${code}`);
    const h = tenants.getTenant(host.id);
    assert.equal(routeDemo(h, { waId: '447700902001', text: 'hello' }), null, 'not linked: the host answers');
    const r = routeDemo(h, { waId: '447700902001', text: `demo ${code.toLowerCase()}` });
    assert.equal(r.tenant.id, demo.id);
    assert.equal(r.event.text, 'hi');
    assert.equal(routeDemo(h, { waId: '447700902001', text: 'do you deliver?' }).tenant.id, demo.id, 'stays linked');
    assert.match(routeDemo(h, { waId: '447700902001', text: 'exit demo' }).exit, /left the demo/);
    assert.equal(routeDemo(h, { waId: '447700902001', text: 'do you deliver?' }), null);
    assert.equal(routeDemo(tenants.getTenant(demo.id), { waId: '447700902001', text: `DEMO ${code}` }), null, 'only on the host number');
    forgetDemo(demo.id);
    assert.match(routeDemo(h, { waId: '447700902002', text: `DEMO ${code}` }).exit, /expired/);
  } finally { delete process.env.DEMO_HOST_TENANT_ID; }
});

test('a demo answered on the platform number is recorded under the demo', async () => {
  const host = makeTenant();
  const demo = makeTenant();
  const sink = [];
  await createSender(tenants.getTenant(host.id), { sink, logAs: tenants.getTenant(demo.id) })('447700902003', { type: 'text', text: 'Hello from the demo' });
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND wa_id = '447700902003' AND direction = 'out'").get(demo.id).n, 1);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND wa_id = '447700902003'").get(host.id).n, 0);
});

test('one-screen checkout: the form carries the shop\'s choices; its answers continue the checkout', async () => {
  const json = checkoutFlowJson();
  assert.equal(json.screens[0].id, 'CHECKOUT');
  assert.ok(json.screens[0].layout.children.some((c) => c.type === 'Footer' && c['on-click-action'].name === 'complete'));
  const t = makeTenant({ ordering: { flowCheckout: { enabled: true, flowId: '998877' }, slots: { enabled: true, days: 2, times: ['10:00-12:00', '14:00-16:00'], leadHours: 0 } } });
  const wa = '447700902004';
  await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: 'q:2' });
  let r = await say(t, wa, 'checkout');
  const form = r.find((m) => m.type === 'flow');
  assert.ok(form, 'sends the form');
  assert.equal(form.flowId, '998877');
  assert.deepEqual(form.data.fulfilment_options.map((o) => o.id), ['delivery', 'pickup']);
  assert.ok(form.data.slots.length >= 1);
  const p = toGraphPayload(wa, form);
  assert.equal(p.interactive.action.parameters.flow_action_payload.screen, 'CHECKOUT');
  assert.ok(p.interactive.action.parameters.flow_action_payload.data.has_slots);
  const sent = [];
  await engine.handleInbound(tenants.getTenant(t.id), { waId: wa, kind: 'form', response: { flow_token: form.token, fulfilment: 'pickup', slot: form.data.slots[0].id, note: 'Ring the bell' } }, async (to, m) => to === wa && sent.push(m));
  assert.deepEqual(ids(sent), ['pay:cod', 'pay:bank_transfer'], 'collection, time and note filled in: straight to payment');
  r = await say(t, wa, { action: 'pay:cod' });
  assert.match(r[0].text, /Collection/);
  assert.match(r[0].text, /Note: Ring the bell/);
  assert.match(r[0].text, new RegExp(form.data.slots[0].title.split(' · ')[0]));

  const wa2 = '447700902005'; // typing instead of opening the form: the normal buttons
  await say(t, wa2, { action: 'v:mug|mug' });
  await say(t, wa2, { action: 'q:1' });
  await say(t, wa2, 'checkout');
  r = await say(t, wa2, 'I just want it delivered');
  assert.deepEqual(ids(r), ['ful:delivery', 'ful:pickup']);
  const fm = flowCheckoutMessage({ ordering: { flowCheckout: { flowId: '1' } } }, { fulfilment: ['pickup'], slots: [], token: 'checkout:x' });
  assert.equal(fm.data.has_slots, false);
});

test('missed call: WhatsApp only to people inside the 24h window; others become a call-back task', async () => {
  const t = makeTenant({ missedCall: { enabled: true, key: 'k-secret-123' }, whatsapp: { phoneNumberId: 'PN', accessToken: 'x' } });
  const sent = [];
  const send = async (to, m) => sent.push({ to, m });
  assert.equal((await handleMissedCall(t.id, 'wrong', '07700 902006', { send })).status, 401);
  let r = await handleMissedCall(t.id, 'k-secret-123', '07700 902006', { send });
  assert.equal(r.outcome, 'callback', 'never messaged us: no WhatsApp');
  assert.equal(sent.filter((s) => s.to === '447700902006').length, 0);
  assert.ok(getDb().prepare("SELECT 1 FROM chat_leads WHERE tenant_id = ? AND wa_id = '447700902006' AND topic = 'Missed call'").get(t.id));
  assert.equal((await handleMissedCall(t.id, 'k-secret-123', '07700 902006', { send })).outcome, 'duplicate');
  await say(t, '447700902007', 'hi'); // a recent customer
  r = await handleMissedCall(t.id, 'k-secret-123', '+447700902007', { send });
  assert.equal(r.outcome, 'whatsapp');
  assert.match(sent.find((s) => s.to === '447700902007').m.text, /Sorry we missed your call/);
  assert.equal((await handleMissedCall(makeTenant().id, 'x', '07700 902008')).status, 401, 'off unless switched on');
});

test('pricing: no set-up fee on Starter and Pro (the growth plan, shown as Pro)', () => {
  const site = fs.readFileSync(new URL('../src/site.js', import.meta.url), 'utf8');
  assert.match(site, /'Set-up', 'Do it yourself \(AI sets it up\)', 'Free \(AI sets it up, we check it\)', 'Free \(AI sets it up, we check it\)', 'From £500, done for you'\]/);
  assert.match(site, /no set-up fee on Starter and Pro/);
  assert.doesNotMatch(fs.readFileSync(new URL('../src/compare.js', import.meta.url), 'utf8'), /plus set-up from £500/);
});
