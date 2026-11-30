// Batch 21: taking orders – open / busy / paused, ordering hours, prep time, tips, service charge, checkout questions,
// owner commands from the phone, and the trust line under "Pay now".
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { parseHours, hoursState, orderingState, readyText, staffCommand, checkoutQuestions, tipAmount, serviceCharge, tipPercents, payTrustLine } = await import('../src/bot/ordering.js');
const { quote } = await import('../src/bot/pricing.js');
const { listOrders } = await import('../src/bot/orders.js');
const { renderStorefront } = await import('../src/routes/public.js');
const { wooStore } = await import('../src/stores/woocommerce.js');
const { shopifyStore } = await import('../src/stores/shopify.js');

const MON_NOON = new Date('2026-11-30T12:00:00Z'); // Monday, 12:00 in London (GMT)
const HOURS = { enabled: true, mon: '11:30-14:00, 17:00-01:00', tue: '11:30-22:00', wed: '', thu: '', fri: '', sat: '', sun: '' };

test('ordering hours: ranges, past midnight, and when the shop next opens', () => {
  assert.deepEqual(parseHours('11:30-14:00, 17:00-23:00'), [[690, 840], [1020, 1380]]);
  assert.deepEqual(parseHours('17:00-01:00'), [[1020, 1500]], 'an end before the start runs past midnight');
  assert.deepEqual(parseHours('9-5pm nonsense'), []);
  assert.equal(hoursState(HOURS, { now: MON_NOON }).open, true);
  assert.deepEqual(hoursState(HOURS, { now: new Date('2026-11-30T15:00:00Z') }), { open: false, next: 'today at 17:00' });
  assert.equal(hoursState(HOURS, { now: new Date('2026-12-01T00:30:00Z') }).open, true, "Monday's 17:00-01:00 still open at 00:30 Tuesday");
  assert.deepEqual(hoursState(HOURS, { now: new Date('2026-11-29T12:00:00Z') }), { open: false, next: 'tomorrow at 11:30' });
  assert.equal(hoursState({ enabled: false }, { now: MON_NOON }).open, true, 'hours off = always open');
});

test('ordering state: paused, closed (with and without pre-orders), busy and prep time', () => {
  const S = (ordering) => ({ business: { timezone: 'Europe/London' }, ordering });
  assert.equal(orderingState(S({ status: 'paused' })).ok, false);
  assert.match(orderingState(S({ status: 'paused', pausedMessage: 'Back at 6pm!' })).message, /Back at 6pm/);
  const closed = orderingState(S({ hours: HOURS }), { now: new Date('2026-11-30T15:00:00Z') });
  assert.equal(closed.ok, false);
  assert.match(closed.message, /closed right now – we open again today at 17:00/);
  const pre = orderingState(S({ hours: HOURS, slots: { enabled: true } }), { now: new Date('2026-11-30T15:00:00Z') });
  assert.equal(pre.ok, true);
  assert.equal(pre.preorder, true);
  const busy = orderingState(S({ status: 'busy', prepMinutes: 25 }));
  assert.equal(busy.waitMinutes, 45, 'busy with no busy time set = usual wait + 20');
  assert.match(busy.message, /about 45 minutes/);
  assert.equal(orderingState(S({ status: 'busy', busyMinutes: 60 })).waitMinutes, 60);
  assert.equal(readyText(S({ prepMinutes: 25 }), { fulfilment: 'pickup' }), '⏱️ Ready for collection in about 25 minutes.');
  assert.equal(readyText(S({ prepMinutes: 25 }), { fulfilment: 'delivery', slot: 'Today · 18:00–19:00' }), '', 'a chosen time slot says it all');
  assert.equal(readyText(S({})), '', 'no prep time set = say nothing');
});

test('owner commands, tips, service charge, questions and the pay trust line', () => {
  assert.deepEqual(staffCommand('Pause orders'), { status: 'paused' });
  assert.deepEqual(staffCommand('busy 40 mins'), { status: 'busy', busyMinutes: 40 });
  assert.deepEqual(staffCommand('busy'), { status: 'busy' });
  assert.deepEqual(staffCommand('open orders!'), { status: 'open' });
  assert.equal(staffCommand('are you busy today?'), null, 'customers asking questions are not commands');
  assert.deepEqual(tipPercents({ tips: { enabled: true, percents: '10, 15, 20' } }), [10, 15]);
  assert.deepEqual(tipPercents({ tips: { enabled: false, percents: [10] } }), []);
  assert.equal(tipAmount({ percent: 10 }, 17), 1.7);
  assert.equal(tipAmount({ amount: 2 }, 17), 2);
  assert.equal(serviceCharge({ serviceCharge: { percent: 12.5 } }, 20), 2.5);
  assert.equal(serviceCharge({ serviceCharge: { fixed: 0.5 } }, 20), 0.5);
  assert.deepEqual(checkoutQuestions({ questions: 'Any allergies? *\n\nGift message' }), [{ text: 'Any allergies?', required: true }, { text: 'Gift message', required: false }]);
  assert.match(payTrustLine({ stripe: true }), /Stripe.*Apple Pay.*never see your card/);
  assert.match(payTrustLine({ store: 'shopify' }), /our own website/);
});

test('quote: service charge and tip on the items after discount, never on delivery', () => {
  const t = makeTenant({ ordering: { serviceCharge: { percent: 10, label: 'Service' }, promoCodes: [{ code: 'FIVER', type: 'fixed', value: 5 }] } });
  const cart = [{ productId: 'mug', variantId: 'mug', title: 'White Mug', price: 10, quantity: 2 }];
  const q = quote(t, cart, { fulfilment: 'delivery', address: '1 High St SW1A 1AA', promoCode: 'FIVER', tip: { percent: 10 } });
  assert.equal(q.discount, 5);
  assert.equal(q.serviceFee, 1.5);
  assert.equal(q.serviceLabel, 'Service');
  assert.equal(q.tip, 1.5);
  assert.equal(q.total, 15 + 3.5 + 1.5 + 1.5);
});

test('paused: checkout says so and keeps the cart; no order is placed', async () => {
  const t = makeTenant({ ordering: { status: 'paused', pausedMessage: "We're closed for a private party tonight." } });
  const wa = '447700900111';
  await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: 'q:1' });
  const r = await say(t, wa, 'checkout');
  assert.match(r[0].text, /private party/);
  assert.match(r[0].text, /cart is saved/);
  assert.deepEqual(ids(r), ['browse', 'human']);
  assert.equal(listOrders(t.id, { waId: wa }).length, 0);
});

test('checkout with a tip, a service charge, a required and an optional question, and a prep time', async () => {
  const t = makeTenant({ ordering: { prepMinutes: 25, status: 'busy', busyMinutes: 40, tips: { enabled: true, percents: [10] }, serviceCharge: { percent: 10 }, questions: 'Any allergies? *\nGift message' } });
  const wa = '447700900222';
  await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: 'q:2' }); // £17.00
  let r = await say(t, wa, 'checkout');
  assert.match(r[0].text, /very busy right now, so orders are taking about 40 minutes/);
  r = await say(t, wa, { action: 'ful:pickup' });
  r = await say(t, wa, { action: 'pay:cod' });
  assert.deepEqual(ids(r), ['tip:10', 'tip:0']);
  assert.match(r[0].buttons[0].title, /10% \(£1\.70\)/);
  r = await say(t, wa, { action: 'tip:10' });
  assert.match(r[0].text, /Any allergies\?/);
  assert.deepEqual(ids(r), [], 'a required question has no Skip button');
  r = await say(t, wa, { action: 'qskip' });
  assert.match(r[0].text, /needed for your order/);
  r = await say(t, wa, 'No nuts please');
  assert.match(r[0].text, /Gift message/);
  assert.deepEqual(ids(r), ['qskip']);
  r = await say(t, wa, { action: 'qskip' });
  const summary = r[0].text;
  assert.match(summary, /Service charge: £1\.70/);
  assert.match(summary, /Tip: £1\.70/);
  assert.match(summary, /Total: £20\.40/);
  assert.match(summary, /Any allergies\? No nuts please/);
  assert.match(summary, /Ready for collection in about 40 minutes/);
  r = await say(t, wa, { action: 'confirm' });
  assert.match(r[0].text, /Service charge — £1\.70/);
  assert.match(r[0].text, /Tip — £1\.70/);
  const [o] = listOrders(t.id, { waId: wa });
  assert.equal(o.subtotal, 20.4);
  assert.equal(o.tip, 1.7);
  assert.equal(o.service_fee, 1.7);
  assert.match(o.notes, /Any allergies\? No nuts please/);
});

test('a typed tip amount and "no thanks" both work', async () => {
  const t = makeTenant({ ordering: { tips: { enabled: true, percents: [10, 15] } } });
  const wa = '447700900333';
  await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: 'q:1' });
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:pickup' });
  let r = await say(t, wa, { action: 'pay:cod' });
  assert.deepEqual(ids(r), ['tip:10', 'tip:15', 'tip:0']);
  r = await say(t, wa, '£2');
  assert.match(r[0].text, /Tip: £2\.00/);
  const wa2 = '447700900334';
  await say(t, wa2, { action: 'v:mug|mug' });
  await say(t, wa2, { action: 'q:1' });
  await say(t, wa2, 'checkout');
  await say(t, wa2, { action: 'ful:pickup' });
  await say(t, wa2, { action: 'pay:cod' });
  r = await say(t, wa2, 'no thanks');
  assert.doesNotMatch(r[0].text, /Tip:/);
  assert.match(r[0].text, /Total: £8\.50/);
});

test('owner texts "pause orders" / "busy 30" / "open orders" from a staff number', async () => {
  const t = makeTenant({ notifications: { staffWaIds: ['447700900999'] } });
  let r = await say(t, '447700900999', 'pause orders');
  assert.match(r[0].text, /Orders paused/);
  assert.equal(tenants.getTenant(t.id).settings.ordering.status, 'paused');
  r = await say(t, '447700900999', 'busy 30');
  assert.match(r[0].text, /about 30 minutes/);
  assert.equal(tenants.getTenant(t.id).settings.ordering.busyMinutes, 30);
  r = await say(t, '447700900999', 'open orders');
  assert.match(r[0].text, /Orders open/);
  r = await say(t, '447700900123', 'pause orders'); // a customer: not a command
  assert.equal(tenants.getTenant(t.id).settings.ordering.status, 'open');
});

test('storefront: paused notice at the top, checkout questions and tip on the web form', async () => {
  const t = makeTenant({ storefront: { mode: 'cart' }, ordering: { status: 'paused', questions: 'Any allergies? *', tips: { enabled: true, percents: [10] } } });
  const html = await renderStorefront(tenants.getTenant(t.id));
  assert.match(html, /not taking orders right now/);
  assert.match(html, /<input name="q0" maxlength="300" required>/);
  assert.match(html, /<option value="10">10%<\/option>/);
});

test('stores get the service charge and tip as extra lines', async () => {
  const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  let posted;
  let f = mock.method(globalThis, 'fetch', async (url, opts) => { posted = JSON.parse(opts.body); return ok({ id: 9, number: '9', total: '23.40', currency: 'GBP' }); });
  await wooStore({ url: 'https://shop.example.com', consumerKey: 'ck', consumerSecret: 'cs' }).createOrder({ items: [{ productId: '5', quantity: 1, price: 20 }], customer: { name: 'Jane', phone: '447700900000' }, paymentMethod: 'cod', fulfilment: 'pickup', fees: [{ name: 'Service charge', amount: 2 }, { name: 'Tip', amount: 1.4 }] });
  assert.deepEqual(posted.fee_lines, [{ name: 'Service charge', total: '2.00', tax_status: 'none' }, { name: 'Tip', total: '1.40', tax_status: 'none' }]);
  f.mock.restore();
  let input;
  f = mock.method(globalThis, 'fetch', async (url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    if (query.includes('shop { currencyCode }')) return ok({ data: { shop: { currencyCode: 'GBP' } } });
    input = variables.input;
    return ok({ data: { draftOrderCreate: { draftOrder: { id: 'gid://shopify/DraftOrder/5', name: '#D5', invoiceUrl: 'https://shop/i', totalPriceSet: { shopMoney: { amount: '23.40', currencyCode: 'GBP' } } }, userErrors: [] } } });
  });
  await shopifyStore({ domain: 'demo.myshopify.com', adminToken: 'shpat_x' }).createOrder({ items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }], customer: { name: 'Jane', phone: '447700900000' }, paymentMethod: 'payment_link', fulfilment: 'pickup', fees: [{ name: 'Tip', amount: 1.4 }] });
  assert.deepEqual(input.lineItems[1], { title: 'Tip', quantity: 1, originalUnitPriceWithCurrency: { amount: 1.4, currencyCode: 'GBP' }, requiresShipping: false, taxable: false });
  f.mock.restore();
});
