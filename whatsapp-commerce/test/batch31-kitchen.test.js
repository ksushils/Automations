// Kitchen screen: secret link, open tickets with item notes, Start → Ready → Done, a new link kills the old one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { createApp } = await import('../src/server.js');
const { ensureKitchenKey, kitchenTickets } = await import('../src/kitchen.js');

function order(t, over = {}) {
  const o = { status: 'new', payment_status: 'unpaid', payment_method: 'cod', fulfilment: 'pickup', customer_name: 'Sam Jones', slot: 'Today 18:30', notes: 'Note: ring the bell', ...over };
  const items = JSON.stringify([{ title: 'Burger (📝 no onions)', baseTitle: 'Burger', note: 'no onions', quantity: 2, price: 6 }, { title: 'Chips', quantity: 1, price: 3 }]);
  const r = getDb().prepare('INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, customer_name, address, slot, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(t.id, '447700931201', over.ref || 'WA-1', o.status, o.payment_status, o.payment_method, o.fulfilment, items, 15, o.customer_name, o.address || null, o.slot, o.notes);
  return Number(r.lastInsertRowid);
}

test('tickets: open orders only, item notes split out, unpaid card orders flagged', () => {
  const t = makeTenant();
  order(t, { ref: 'WA-1' });
  order(t, { ref: 'WA-2', payment_method: 'payment_link', fulfilment: 'delivery', address: '1 High St' });
  order(t, { ref: 'WA-3', status: 'completed' });
  const k = kitchenTickets(t.id);
  assert.deepEqual(k.map((x) => x.ref), ['WA-1', 'WA-2']);
  assert.deepEqual(k[0].items[0], { qty: 2, title: 'Burger', note: 'no onions' });
  assert.equal(k[0].name, 'Sam');
  assert.equal(k[0].notes, 'Note: ring the bell');
  assert.equal(k[0].awaitingPayment, false);
  assert.equal(k[1].awaitingPayment, true);
  assert.equal(k[1].address, '1 High St');
});

test('the page and its API need the secret link; Start → Ready → Done moves the order; a new link kills the old', async () => {
  const t = makeTenant();
  const id = order(t);
  const key = ensureKitchenKey(tenants.getTenant(t.id));
  const s = createApp().listen(0);
  const base = `http://127.0.0.1:${s.address().port}/kitchen/${t.id}`;
  try {
    assert.equal((await fetch(`${base}?k=wrong`)).status, 404);
    assert.equal((await fetch(base)).status, 404);
    const page = await fetch(`${base}?k=${key}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    const js = html.match(/<script>([\s\S]*)<\/script>/)[1];
    assert.doesNotThrow(() => new Function(js), 'the page script parses');
    let j = await (await fetch(`${base}/orders?k=${key}`)).json();
    assert.equal(j.tickets.length, 1);
    const move = (status) => fetch(`${base}/orders/${id}?k=${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) }).then((r) => r.json());
    assert.equal((await move('preparing')).ok, true);
    assert.equal((await move('ready')).ok, true);
    assert.equal(getDb().prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'ready');
    assert.equal((await move('cancelled')).ok, false, 'only the kitchen steps');
    assert.equal((await move('completed')).ok, true);
    j = await (await fetch(`${base}/orders?k=${key}`)).json();
    assert.equal(j.tickets.length, 0, 'done orders leave the screen');
    const fresh = ensureKitchenKey(tenants.getTenant(t.id), { fresh: true });
    assert.notEqual(fresh, key);
    assert.equal((await fetch(`${base}/orders?k=${key}`)).status, 404);
    assert.equal((await fetch(`${base}/orders?k=${fresh}`)).status, 200);
  } finally { s.close(); }
});

test('the kitchen key is a secret: encrypted at rest and hidden from the dashboard settings', async () => {
  const t = makeTenant();
  const key = ensureKitchenKey(tenants.getTenant(t.id));
  const raw = getDb().prepare('SELECT settings FROM tenants WHERE id = ?').get(t.id).settings;
  assert.ok(!raw.includes(key));
  const { redactSettings } = await import('../src/db.js');
  assert.equal(redactSettings(tenants.getTenant(t.id).settings).kitchen.key, '••••••');
});
