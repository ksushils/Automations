import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { makeTenant, say, tenants } from './helpers.js';
import { config } from '../src/config.js';
import { addTextDoc, menuFileLinks, importMenuFiles, onboardFromWebsite, ONBOARD_PAGES } from '../src/knowledge.js';
import { factSheet, sheetText } from '../src/ai/factSheet.js';
import { claimSentences, supportedLocally, checkClaims, SAFE_LINE } from '../src/ai/claims.js';
import { needsStrongModel, replyModel } from '../src/ai/direct.js';
import { runTool, budgetOf, budgetSearch } from '../src/ai/storeTools.js';
import { getStore } from '../src/stores/index.js';
import { getDb } from '../src/db.js';

// Phase 2 – smarter answers: fact sheet first, claim checker, smart model choice, product finder, deeper first read

function fakeLlm(handler) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      calls.push({ body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(handler(body, calls.length)));
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, calls, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

test('fact sheet: the key facts from the pages, missing ones named, refreshed when pages change', () => {
  const t = makeTenant();
  addTextDoc(t.id, { name: 'Contact', text: 'Call us on 020 7946 0123 or email hello@mugshop.co.uk. We are open Monday to Friday 9am to 5pm.', source: 'url', url: 'https://mugshop.test/contact' });
  addTextDoc(t.id, { name: 'Returns', text: 'You can return unused mugs within 30 days for a full refund.', source: 'url', url: 'https://mugshop.test/returns' });
  const s = factSheet(tenants.getTenant(t.id));
  assert.match(s, /Phone: 020 7946 0123 \(Contact\)/);
  assert.match(s, /Email: hello@mugshop\.co\.uk/);
  assert.match(s, /Opening hours:\n- .*Monday to Friday 9am to 5pm/);
  assert.match(s, /Returns, refunds or cancellations:\n- You can return unused mugs within 30 days/);
  assert.match(s, /Not found on the shop's pages: .*Areas covered/);
  assert.ok(!/Delivery or collection:/.test(s));
  addTextDoc(t.id, { name: 'Delivery', text: 'We deliver across London for £3.50, free over £40.', source: 'url', url: 'https://mugshop.test/delivery' });
  assert.match(factSheet(tenants.getTenant(t.id)), /Delivery or collection:\n- We deliver across London/, 'a new page refreshes the cached sheet');
  assert.equal(sheetText({ summary: { pages: 0 }, facts: [] }), '', 'no pages, no sheet');
});

test('fact sheet goes to the AI with every message', async () => {
  const llm = await fakeLlm(() => ({ choices: [{ message: { role: 'assistant', content: 'We are open 9am to 5pm, Monday to Friday.' } }] }));
  const prev = { ...config };
  Object.assign(config, { aiBaseUrl: llm.url, aiApiKey: 'sk-test', embeddingsModel: '' });
  try {
    const t = makeTenant({ ai: { provider: 'direct' } });
    addTextDoc(t.id, { name: 'Contact', text: 'We are open Monday to Friday 9am to 5pm. Call 020 7946 0123.', source: 'url', url: 'https://mugshop.test/contact' });
    await say(t, '447700904001', 'what is the price of a mug');
    const data = llm.calls[0].body.messages.find((m) => m.role === 'system' && m.content.includes('<shop_data>')).content;
    assert.match(data, /Fact sheet[\s\S]*Phone: 020 7946 0123[\s\S]*Monday to Friday 9am to 5pm/);
  } finally { Object.assign(config, prev); llm.srv.close(); }
});

test('claim checker: finds policy claims, passes ones found in the sources, removes unsupported ones', async () => {
  const answer = 'Thanks for asking! We offer free returns on everything. Yes, we deliver to Leeds. What size would you like?';
  assert.deepEqual(claimSentences(answer), ['We offer free returns on everything.', 'Yes, we deliver to Leeds.']);
  assert.deepEqual(claimSentences('I\'m not sure about refunds – the team can confirm.'), []);
  assert.ok(supportedLocally('We offer free returns on everything.', 'Free returns within 30 days.'));
  assert.ok(!supportedLocally("We don't offer free returns.", 'Free returns within 30 days.'), 'a "we don\'t" always gets checked');

  let asked = 0;
  const ok = await checkClaims('We offer free returns.', 'Free returns within 30 days', { ask: async () => { asked++; return '{}'; } });
  assert.equal(asked, 0, 'found in the sources: no AI call');
  assert.equal(ok.answer, 'We offer free returns.');

  const r = await checkClaims(answer, 'We deliver across West Yorkshire. Returns accepted within 14 days if unused.', { ask: async (msgs) => { assert.match(msgs[1].content, /1\. We offer free returns[\s\S]*2\. Yes, we deliver to Leeds/); return '{"results":["contradicted","supported"]}'; } });
  assert.deepEqual(r.removed, ['We offer free returns on everything.']);
  assert.ok(!/free returns/.test(r.answer));
  assert.match(r.answer, /Yes, we deliver to Leeds\./);
  assert.ok(r.answer.endsWith(`${SAFE_LINE}

What size would you like?`), r.answer); // a closing question stays last

  const broken = await checkClaims(answer, '', { ask: async () => { throw new Error('timeout'); } });
  assert.equal(broken.answer, answer, 'a failed check never changes the answer');
  const junk = await checkClaims(answer, '', { ask: async () => 'not json' });
  assert.equal(junk.answer, answer);
});

test('claim checker in the AI turn: an invented promise is taken out', async () => {
  const llm = await fakeLlm((body, n) => {
    if (n === 1) return { choices: [{ message: { role: 'assistant', content: 'Our mugs are dishwasher safe. We offer free next-day delivery on all orders.' } }] };
    return { choices: [{ message: { role: 'assistant', content: '{"results":["not_mentioned"]}' } }] };
  });
  const prev = { ...config };
  Object.assign(config, { aiBaseUrl: llm.url, aiApiKey: 'sk-test', embeddingsModel: '' });
  try {
    const t = makeTenant({ ai: { provider: 'direct' } });
    const r = await say(t, '447700904002', 'do your mugs go in the dishwasher');
    const text = r.map((m) => m.text || '').join('\n');
    assert.equal(llm.calls.length, 2, 'one small check');
    assert.equal(llm.calls[1].body.temperature, 0);
    assert.ok(!/next-day/.test(text), text);
    assert.match(text, /dishwasher safe/);
    assert.match(text, /not certain about that/);
  } finally { Object.assign(config, prev); llm.srv.close(); }
});

test('smart model choice: hard questions get the stronger model, simple ones stay cheap', () => {
  for (const q of ['My order never arrived and I want a refund', 'Which is better, the Classic Tee or the Pro Tee?', 'Do you deliver? And how much is it?', 'x'.repeat(300)]) assert.ok(needsStrongModel(q), q);
  for (const q of ['what time do you open', 'do you have mugs']) assert.ok(!needsStrongModel(q), q);
  const prev = config.aiModelPremium;
  try {
    config.aiModelPremium = 'strong/model';
    const t = { ...tenants.getTenant(makeTenant().id), plan: 'starter' };
    assert.equal(replyModel(t, 'what time do you open'), undefined);
    assert.equal(replyModel(t, 'my order arrived broken, this is unacceptable'), 'strong/model');
    assert.equal(replyModel({ ...t, settings: { ...t.settings, ai: { smartModel: false } } }, 'my order arrived broken'), undefined, 'the shop can switch it off');
    assert.equal(replyModel({ ...t, plan: 'pro' }, 'hi'), 'strong/model', 'Managed plan: always');
    config.aiModelPremium = '';
    assert.equal(replyModel(t, 'my order arrived broken'), undefined, 'no stronger model set up: unchanged');
  } finally { config.aiModelPremium = prev; }
});

test('product finder: budgets, filters and side-by-side comparison', async () => {
  assert.deepEqual(budgetOf('something under £10 for my dad'), { min: 0, max: 10 });
  assert.deepEqual(budgetOf('between £14 and £20'), { min: 14, max: 20 });
  assert.equal(budgetOf('kids under 10'), null);
  const t = tenants.getTenant(makeTenant().id);
  const store = getStore(t);
  assert.deepEqual((await budgetSearch(store, 'something under £10', budgetOf('something under £10'))).map((p) => p.id), ['mug']);
  assert.deepEqual((await budgetSearch(store, 'a tee under £20', { min: 0, max: 20 })).map((p) => p.id), ['tee']);
  const r = await runTool({ tenant: t, waId: '447700904003' }, 'search_products', { query: '', max_price: 10 });
  assert.deepEqual(r.products.map((p) => p.product_id), ['mug']);
  const sorted = await runTool({ tenant: t, waId: '447700904003' }, 'search_products', { query: '', sort: 'price_high' });
  assert.equal(sorted.products[0].product_id, 'tee');
  const c = await runTool({ tenant: t, waId: '447700904003' }, 'compare_products', { product_ids: ['tee', 'mug'] });
  assert.equal(c.compare.length, 2);
  assert.equal(c.compare[0].lowest_price, '£15.00');
  assert.match(c.note, /Compare only/);
  assert.ok((await runTool({ tenant: t, waId: '447700904003' }, 'compare_products', { product_ids: ['tee'] })).error);
});

test('the assist-mode AI is shown only products that fit the budget', async () => {
  const llm = await fakeLlm(() => ({ choices: [{ message: { role: 'assistant', content: 'The White Mug is £8.50.' } }] }));
  const prev = { ...config };
  Object.assign(config, { aiBaseUrl: llm.url, aiApiKey: 'sk-test', embeddingsModel: '' });
  try {
    const t = makeTenant({ ai: { provider: 'direct' } });
    await say(t, '447700904004', 'anything under £10?');
    const data = llm.calls[0].body.messages.find((m) => m.role === 'system' && m.content.includes('<shop_data>')).content;
    const products = data.split('Matching products:')[1].split('\n\n')[0];
    assert.match(products, /White Mug/);
    assert.ok(!/Classic Tee/.test(products));
  } finally { Object.assign(config, prev); llm.srv.close(); }
});

// a one-page PDF with real text (same builder as the extract test)
function textPdf(content) {
  const stream = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${content}) Tj ET`, 'latin1'));
  return Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + stream.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1'), stream, Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
}

function site(pages) {
  const srv = http.createServer((req, res) => {
    const path = decodeURIComponent(req.url.split('?')[0]);
    const p = pages[path];
    if (!p) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': p.type || 'text/html' });
    res.end(p.body);
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, origin: `http://127.0.0.1:${srv.address().port}` })));
}

test('menu files: PDF menus and menu photos linked from the page are found (same site only)', () => {
  const html = '<a href="/files/Takeaway-Menu.pdf">Our menu</a> <a href="/docs/terms.pdf">Terms</a> <a href="https://other.example/menu.pdf">x</a> <a href="/price-list-2026.pdf">download</a><img src="/img/menu-board.jpg" alt=""><img src="/img/team.jpg" alt="our team">';
  const l = menuFileLinks(html, 'https://shop.example');
  assert.deepEqual(l.pdfs, ['https://shop.example/files/Takeaway-Menu.pdf', 'https://shop.example/price-list-2026.pdf']);
  assert.deepEqual(l.images, ['https://shop.example/img/menu-board.jpg']);
});

test('deeper first read: up to 40 pages from the site menu, plus the PDF price list', async () => {
  const filler = 'We are a friendly family business serving the local area with care and attention to detail every single day of the week. '.repeat(3);
  const pages = { '/': { body: `<html><head><title>Big Shop</title></head><body><nav>${Array.from({ length: 50 }, (_, i) => `<a href="/page-${i}">Page ${i}</a>`).join(' ')} <a href="/prices.pdf">Price list</a></nav><p>${filler}</p></body></html>` } };
  for (let i = 0; i < 50; i++) pages[`/page-${i}`] = { body: `<html><head><title>Page ${i}</title></head><body><p>Page number ${i}. ${filler} Unique words: item${i}.</p></body></html>` };
  pages['/prices.pdf'] = { type: 'application/pdf', body: textPdf('Full service price list: deep clean 120 pounds, standard clean 60 pounds.') };
  const { srv, origin } = await site(pages);
  const prev = config.allowPrivateFetch;
  config.allowPrivateFetch = true;
  try {
    const t = makeTenant();
    const r = await onboardFromWebsite(t.id, origin);
    const docs = getDb().prepare("SELECT name, url FROM knowledge_docs WHERE tenant_id = ? AND status != 'deleted'").all(t.id);
    const htmlPages = docs.filter((d) => /\/page-\d+$|\/$/.test(d.url || ''));
    assert.equal(htmlPages.length, ONBOARD_PAGES, `read ${htmlPages.length} pages`);
    assert.ok(docs.some((d) => /^PDF: prices\.pdf/.test(d.name)), 'the PDF price list is learnt');
    assert.ok(r.imported.length > ONBOARD_PAGES);
  } finally { config.allowPrivateFetch = prev; srv.close(); }
});

test('importMenuFiles: a scanned PDF is skipped without vision, a text PDF is added', async () => {
  const { srv, origin } = await site({ '/menu.pdf': { type: 'application/pdf', body: textPdf('Margherita 9.00 Pepperoni 11.00 Garlic bread 4.00 and more tasty things') }, '/scan.pdf': { type: 'application/pdf', body: Buffer.from('%PDF-1.4 no text') } });
  const prev = config.allowPrivateFetch;
  config.allowPrivateFetch = true;
  try {
    const t = makeTenant();
    const added = await importMenuFiles(t.id, origin, [`<a href="${origin}/menu.pdf">Menu</a> <a href="${origin}/scan.pdf">Price list</a>`], { vision: false });
    assert.deepEqual(added.map((d) => d.name), ['PDF: menu.pdf']);
  } finally { config.allowPrivateFetch = prev; srv.close(); }
});

test('claim checker trusts what the shop’s own tools returned (check_delivery)', async () => {
  const { toolFacts } = await import('../src/ai/direct.js');
  const facts = toolFacts(JSON.stringify({ postcode: 'SW1A 1AA', delivers: true, delivery_fee: '£3.50' }));
  assert.match(facts, /We deliver to SW1A 1AA/);
  let asked = 0;
  const r = await checkClaims('Good news, we deliver to SW1A 1AA! The fee is £3.50.', facts, { ask: async () => { asked++; return '{"results":["not_mentioned"]}'; } });
  assert.equal(asked, 0);
  assert.match(r.answer, /we deliver to SW1A 1AA/);
  assert.equal(toolFacts('not json'), '');
});

test('fact sheet ignores privacy-notice wording for delivery and areas', () => {
  const t = makeTenant();
  addTextDoc(t.id, { name: 'Privacy Notice', text: 'What we collect. Coaching, data and video delivered to you under contract.', source: 'url', url: 'https://x.test/privacy' });
  const s = factSheet(tenants.getTenant(t.id));
  assert.ok(!/What we collect/.test(s), s);
  assert.match(s, /Not found on the shop's pages: .*Delivery or collection/);
});

test('prompt caching marks the instructions and the latest customer message for Claude models only', async () => {
  const { withCache } = await import('../src/ai/direct.js');
  const msgs = [{ role: 'system', content: 'rules' }, { role: 'system', content: 'data' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'mug?' }, { role: 'system', content: 'format' }];
  const out = withCache(msgs, 'anthropic/claude-haiku-5.5');
  assert.deepEqual(out[0].content, [{ type: 'text', text: 'rules', cache_control: { type: 'ephemeral' } }]);
  assert.equal(out[4].content[0].cache_control.type, 'ephemeral');
  assert.equal(out[1].content, 'data'); assert.equal(out[2].content, 'hi'); assert.equal(out[5].content, 'format');
  assert.equal(withCache(msgs, 'openai/gpt-5-mini'), msgs);
  assert.equal(msgs[0].content, 'rules'); // the caller's messages are not changed
});

test('a delivery look-up is remembered for the rest of the chat (next turn needs no new look-up)', async () => {
  const { checkedFacts } = await import('../src/ai/storeTools.js');
  const { getConversation } = await import('../src/bot/state.js');
  const t = makeTenant();
  tenants.updateTenantSettings(t.id, { ordering: { fulfilment: ['delivery', 'pickup'], deliveryZones: [{ name: 'Central', postcodes: ['SW1'], fee: 3.5, minOrder: 15 }] } });
  const tenant = tenants.getTenant(t.id);
  const r = await runTool({ tenant, waId: 'web:factchat1' }, 'check_delivery', { postcode: 'SW1A 1AA' });
  assert.equal(r.delivers, true);
  await runTool({ tenant, waId: 'web:factchat1' }, 'check_delivery', { postcode: 'M1 1AE' });
  const facts = checkedFacts(getConversation(t.id, 'web:factchat1'));
  assert.match(facts, /We deliver to SW1A 1AA \(Central\): delivery fee £3\.50, minimum order £15\.00/);
  assert.match(facts, /M1 1AE: no delivery there/);
  assert.equal(checkedFacts(getConversation(t.id, 'web:otherchat')), '');
});
