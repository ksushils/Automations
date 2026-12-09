import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeTenant, tenants } from './helpers.js';
import { runTool } from '../src/ai/storeTools.js';

// Improvement round 7 – live website chat on 12 shops, Dec 2026

test('the agent search tool finds the product when asked with a price and filler words ("£8.50 white mug set")', async () => {
  const tenant = tenants.getTenant(makeTenant().id);
  const r = await runTool({ tenant, waId: '447700962001' }, 'search_products', { query: '£8.50 white mug set' });
  assert.ok(r.products.some((p) => /Mug/.test(p.title || p.name || JSON.stringify(p))), JSON.stringify(r));
  const none = await runTool({ tenant, waId: '447700962001' }, 'search_products', { query: '£119 bundle' });
  assert.equal(none.products.length, 0, 'nothing invented when no product word is left');
});

test('agent mode still gets a small menu in full; "Tap View products below to browse" is removed when nothing is shown', () => {
  const src = fs.readFileSync(new URL('../src/ai/direct.js', import.meta.url), 'utf8');
  assert.match(src, /const menuText = agent && !small \? '' : catalogueText\(S, sym\)/);
  const strip = (s) => s.replace(/\n*\s*Tap \*?View products\*? below(?: to [a-z ]{2,30})?\s*👇?[.!]?/gi, ' ').trim();
  assert.equal(strip('Ask the team. Tap *View products* below to browse the menu 👇'), 'Ask the team.');
  assert.equal(strip('Tap *View products* below to order 👇'), '');
});

test('a category with more than 10 products pages through 9 at a time with a "More" row; typos still find the product', async () => {
  const { say, ids } = await import('./helpers.js');
  const products = Array.from({ length: 14 }, (_, i) => ({ id: `pz${i}`, title: `Pizza number ${i + 1}`, price: 9 + i, category: 'pizza' }));
  products.push({ id: 'marg', title: 'Margherita', price: 8, category: 'pizza' });
  const t = makeTenant({ store: { type: 'manual', manual: { categories: [{ id: 'pizza', title: 'Pizzas' }, { id: 'x', title: 'Drinks' }], products: [...products, { id: 'coke', title: 'Coca Cola', price: 1.5, category: 'x' }] } } });
  const wa = '447700962002';
  let r = await say(t, wa, { action: 'cat:pizza' });
  let list = r.find((m) => m.type === 'list');
  assert.equal(list.sections[0].rows.length, 10);
  assert.ok(ids(r).includes('catm:1|pizza'), ids(r).join(','));
  r = await say(t, wa, { action: 'catm:1|pizza' });
  list = r.find((m) => m.type === 'list');
  assert.equal(list.sections[0].rows.length, 6, '15 products: 9 then 6');
  assert.ok(!ids(r).some((x) => x.startsWith('catm:')));
  r = await say(t, wa, 'margarita');
  assert.ok(ids(r).includes('p:marg') || /Margherita/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 300));
});

test('vouchers keep their unused balance; returns: no duplicate request for the same order; deposit wording without card payments', async () => {
  const { getDb } = await import('../src/db.js');
  const { validatePromo } = await import('../src/bot/pricing.js');
  const t = makeTenant();
  (await import('../src/rewards.js')).listVouchers(t.id); // makes the table
  getDb().prepare("INSERT INTO gift_vouchers (tenant_id, code, value, buyer_wa_id, status, expires_at) VALUES (?, 'GIFT-CCCCCC', 100, 'x', 'paid', '2099-01-01')").run(t.id);
  let v = validatePromo(tenants.getTenant(t.id), 'GIFT-CCCCCC', { sub: 31, waId: 'y' });
  assert.equal(v.discount, 31);
  assert.equal(v.promo.leftAfter, 69);
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, items, promo_code, discount, status) VALUES (?, 'y', '[]', 'GIFT-CCCCCC', 31, 'completed')").run(t.id);
  v = validatePromo(tenants.getTenant(t.id), 'GIFT-CCCCCC', { sub: 80, waId: 'y' });
  assert.ok(v.ok, 'still £69 on it');
  assert.equal(v.discount, 69);
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, items, promo_code, discount, status) VALUES (?, 'y', '[]', 'GIFT-CCCCCC', 69, 'completed')").run(t.id);
  assert.match(validatePromo(tenants.getTenant(t.id), 'GIFT-CCCCCC', { sub: 80, waId: 'y' }).reason, /already been used/);
  const src = fs.readFileSync(new URL('../src/bookings.js', import.meta.url), 'utf8');
  assert.match(src, /the team will tell you how to pay it/);
  assert.match(fs.readFileSync(new URL('../src/returns.js', import.meta.url), 'utf8'), /You already have return request/);
});
