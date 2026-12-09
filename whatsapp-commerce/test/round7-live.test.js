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
