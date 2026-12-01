// Gift vouchers sold in the chat, start to finish: amount or experience → who it's for → message → from → email (web)
// → summary → payment (bank / payment link / the team sends a link) → Mark paid → code + printable voucher.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { getConversation } = await import('../src/bot/state.js');
const { deliverVoucher, listVouchers, findVoucher, voucherSettings } = await import('../src/rewards.js');
const { wantsVoucher } = await import('../src/bot/giftVoucher.js');
const { validatePromo } = await import('../src/bot/pricing.js');
const { buildPrompt } = await import('../src/dify/provision.js');
const { renderVoucher } = await import('../src/routes/public.js');

const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const EXP = [{ name: 'Half-day test day', price: 450, description: 'Up to 4 hours on track' }, { name: 'Passenger ride', price: 99 }];

test('amount voucher on WhatsApp, typed amount, bank transfer; Mark paid sends the code and the voucher page', async () => {
  const t = makeTenant({ vouchers: { enabled: true, amounts: [25, 50, 100], min: 10, max: 500 }, ordering: { bankDetails: 'Sort 00-00-00 Acc 12345678' } });
  const wa = '447700929001';
  let r = await say(t, wa, 'gift voucher');
  assert.deepEqual(ids(r), ['gv:amt:25', 'gv:amt:50', 'gv:amt:100']);
  assert.match(textOf(r), /any amount from £10 to £500/);
  r = await say(t, wa, '£1000');
  assert.match(textOf(r), /from £10 to £500/, 'outside the range: asked again');
  r = await say(t, wa, '75');
  assert.match(textOf(r), /Who's it for/);
  r = await say(t, wa, 'Sam');
  assert.match(textOf(r), /personal message/);
  r = await say(t, wa, 'Happy birthday Sam!');
  assert.match(textOf(r), /who's it from/i);
  assert.ok(ids(r).includes('gv:from'), 'one tap for the name we know');
  r = await say(t, wa, 'Priya');
  assert.match(textOf(r), /Voucher: \*£75\* to spend on anything\nFor: Sam\nFrom: Priya\nMessage: _Happy birthday Sam!_\nValid for 12 months/);
  assert.ok(!/Sent to/.test(textOf(r)), 'no email step on WhatsApp');
  assert.deepEqual(ids(r), ['gv:pay', 'gv:edit', 'gv:cancel']);
  r = await say(t, wa, { action: 'gv:pay' });
  assert.match(textOf(r), /transfer \*£75\* to:\nSort 00-00-00 Acc 12345678\nReference: \*GIFT-[0-9A-F]{6}\*/);
  const [v] = listVouchers(t.id);
  assert.equal(v.status, 'unpaid');
  assert.equal(v.pay_method, 'bank');
  assert.equal(findVoucher(t.id, v.code), null, 'not usable until paid');
  const sent = [];
  await deliverVoucher(tenants.getTenant(t.id), v.id, async (to, m) => sent.push({ to, m }));
  const toBuyer = sent.find((x) => x.to === wa);
  assert.match(toBuyer.m.text, new RegExp(`£75 gift voucher for .*, for Sam:\\n\\n\\*${v.code}\\*`));
  assert.match(toBuyer.m.text, /Use the code at checkout/, 'this shop has an online checkout');
  const url = toBuyer.m.text.match(/https?:\/\/\S+\/v\/\S+/)[0];
  assert.equal(listVouchers(t.id)[0].status, 'paid');
  await deliverVoucher(tenants.getTenant(t.id), v.id, async (to, m) => sent.push({ to, m }));
  assert.equal(sent.filter((x) => x.to === wa).length, 1, 'sent once');
  // the voucher page: only with its key
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  await new Promise((ok) => server.once('listening', ok));
  try {
    const path = new URL(url).pathname + new URL(url).search;
    const base = `http://127.0.0.1:${server.address().port}`;
    const html = await fetch(base + path).then((x) => x.text());
    assert.match(html, /£75</); assert.match(html, /enter it at checkout/); assert.match(html, /For:<\/b> Sam/); assert.match(html, /Happy birthday Sam!/); assert.match(html, new RegExp(v.code));
    assert.equal((await fetch(base + new URL(url).pathname + '?k=wrong')).status, 404);
  } finally { server.close(); }
  // used at checkout like before
  assert.equal(validatePromo(tenants.getTenant(t.id), v.code, { sub: 100, waId: 'x' }).discount, 75);
});

test('experience voucher in the website chat: email step, the team sends the payment link (no Stripe, no bank)', async () => {
  const t = makeTenant({ vouchers: { enabled: true, experiences: EXP }, ordering: { bankDetails: '', paymentMethods: ['cod'] } });
  const wa = 'web:visitorVOUCHER01';
  let r = await say(t, wa, 'Can I buy a gift voucher for my dad?');
  assert.deepEqual(ids(r), ['gv:kind:amount', 'gv:kind:exp']);
  r = await say(t, wa, { action: 'gv:kind:exp' });
  assert.ok(ids(r).includes('gv:exp:0') && ids(r).includes('gv:kind:amount'));
  r = await say(t, wa, { action: 'gv:exp:0' });
  await say(t, wa, { action: 'gv:skip' }); // no name
  await say(t, wa, { action: 'gv:skip' }); // no message
  r = await say(t, wa, { action: 'gv:skip' }); // no "from"
  assert.match(textOf(r), /What email/);
  r = await say(t, wa, 'not an email');
  assert.match(textOf(r), /doesn't look like an email/);
  r = await say(t, wa, 'me@example.com');
  assert.match(textOf(r), /Voucher: \*Half-day test day\* \(£450\)\nSent to: me@example\.com/);
  r = await say(t, wa, { action: 'gv:pay' });
  assert.match(textOf(r), /team will send you a secure payment link here shortly \(and by email\)/);
  const [v] = listVouchers(t.id);
  assert.equal(v.kind, 'experience'); assert.equal(v.title, 'Half-day test day'); assert.equal(v.value, 450); assert.equal(v.email, 'me@example.com'); assert.equal(v.pay_method, 'team');
  assert.equal(getConversation(t.id, wa).state, 'idle');
});

test('the shop\'s payment link is used, with the amount and reference filled in', async () => {
  const t = makeTenant({ vouchers: { enabled: true, amounts: [50] }, ordering: { paymentMethods: ['payment_link'], paymentLinkUrl: 'https://pay.example.com/p?amount={total}&ref={order}' } });
  const wa = '447700929002';
  await say(t, wa, { action: 'gv:start' });
  await say(t, wa, { action: 'gv:amt:50' });
  for (let i = 0; i < 3; i++) await say(t, wa, { action: 'gv:skip' });
  assert.equal(listVouchers(t.id).length, 0, 'nothing reserved before Pay');
  const r = await say(t, wa, { action: 'gv:pay' });
  const cta = r.find((m) => m.type === 'cta');
  assert.match(cta.url, /^https:\/\/pay\.example\.com\/p\?amount=50\.00&ref=GIFT-[0-9A-F]{6}$/);
});

test('a "Gift vouchers" welcome-menu link sells in the chat when vouchers are on; a plain link otherwise', async () => {
  const menu = { enabled: true, options: [{ label: '🎁 Gift vouchers', action: 'link', value: 'https://example.com/experiences/gift' }, { label: '🎁 Buy a voucher', action: 'voucher' }] };
  const on = makeTenant({ vouchers: { enabled: true, amounts: [25] }, welcomeMenu: menu });
  let r = await say(on, '447700929003', { action: 'wm:0' });
  assert.ok(ids(r).includes('gv:amt:25'));
  r = await say(on, '447700929004', { action: 'wm:1' });
  assert.ok(ids(r).includes('gv:amt:25'));
  const off = makeTenant({ welcomeMenu: menu });
  r = await say(off, '447700929005', { action: 'wm:0' });
  assert.ok(r.some((m) => m.type === 'cta' && /gift/.test(m.url)));
});

test('intent: buying a voucher starts it; using one does not', () => {
  const S = { vouchers: { enabled: true } };
  for (const q of ['gift voucher', 'Gift vouchers', 'vouchers', 'Do you do gift vouchers?', "I'd like to buy a gift card", 'Can I get a voucher for my wife', 'voucher for my dad']) assert.equal(wantsVoucher(S, q), true, q);
  for (const q of ['I have a voucher code', 'how do I use my gift voucher', 'Can I redeem a voucher on a test day?', 'what time do you open']) assert.equal(wantsVoucher(S, q), false, q);
  assert.equal(wantsVoucher({}, 'gift voucher'), false, 'vouchers off');
});

test('expired vouchers are refused; the AI is told vouchers are sold in the chat', () => {
  const t = makeTenant({ vouchers: { enabled: true, min: 20, max: 300, experiences: EXP } });
  getDb().prepare("INSERT INTO gift_vouchers (tenant_id, code, value, buyer_wa_id, status, expires_at) VALUES (?, 'GIFT-AAAAAA', 30, 'x', 'paid', '2020-01-01')").run(t.id);
  assert.match(validatePromo(tenants.getTenant(t.id), 'GIFT-AAAAAA', { sub: 50, waId: 'y' }).reason, /expired/);
  const p = buildPrompt(tenants.getTenant(t.id));
  assert.match(p, /Gift vouchers are sold right here in the chat – any amount from £20 to £300, or as an experience: Half-day test day \(£450\), Passenger ride \(£99\)/);
  assert.equal(voucherSettings({ vouchers: { enabled: true, min: 20, max: 300 } }).amounts.join(), '25,50,100');
  // a shop with no online checkout (bookings and enquiries): the code is quoted when booking, never "at checkout"
  const b = makeTenant({ store: { type: 'none' }, vouchers: { enabled: true, max: 2000 } });
  const html = renderVoucher(tenants.getTenant(b.id), { code: 'GIFT-BBBBBB', value: 1000, kind: 'amount', expires_at: '2027-12-01' });
  assert.match(html, /£1,000/); assert.ok(!/checkout/.test(html));
  assert.match(buildPrompt(tenants.getTenant(b.id)), /any amount from £10 to £2,000/);
});
