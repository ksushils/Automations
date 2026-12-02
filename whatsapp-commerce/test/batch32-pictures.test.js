// Pictures in the chat: photo cards for favourites, the menu picture / PDF, and the shop's Meta (WhatsApp) catalogue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, tenants, cloud } = await import('./helpers.js');
const { createApp } = await import('../src/server.js');
const { saveShopFile, retailerIdFor, productCardsMessage, syncCatalogue, ASKS_FOR_MENU } = await import('../src/showcase.js');

const PHOTO = 'https://cdn.test/burger.jpg';
const takeaway = (over = {}) => makeTenant({
  business: { name: 'Ali’s Grill' },
  store: { manual: { categories: [{ id: 'mains', title: 'Mains' }], products: [
    { id: 'burger', title: 'Burger', price: 6, category: 'mains', description: 'Beef, cheese, pickles', image: PHOTO },
    { id: 'wrap', title: 'Chicken Wrap', price: 5.5, category: 'mains', image: 'https://cdn.test/wrap.jpg', variants: [{ id: 'wrap-m', title: 'Mild', price: 5.5 }, { id: 'wrap-h', title: 'Hot', price: 5.5 }] },
    { id: 'chips', title: 'Chips', price: 2.5, category: 'mains' },
  ] } },
  ...over,
});
const cards = (msgs) => msgs.filter((m) => m.type === 'buttons' && m.headerImage);

test('Browse shows favourites as photo cards with Add / Choose buttons, once per chat, on WhatsApp and the website', async () => {
  const t = takeaway();
  for (const who of ['447700932001', 'web:picturesSessionABCDEFG1']) {
    const r = await say(t, who, { action: 'browse' });
    const c = cards(r);
    assert.deepEqual(c.map((m) => m.headerImage), [PHOTO, 'https://cdn.test/wrap.jpg'], 'only products with a photo');
    assert.match(c[0].text, /\*Burger\* – \*£6\.00\*\nBeef, cheese, pickles/);
    assert.equal(c[0].buttons[0].id, 'v:burger|burger', 'one option: straight into the basket');
    assert.equal(c[1].buttons[0].id, 'p:wrap', 'several options: choose first');
    assert.ok(r.some((m) => m.type === 'list'), 'the full list still follows');
    assert.equal(cards(await say(t, who, { action: 'browse' })).length, 0, 'not again a minute later');
  }
  // the WhatsApp message has the photo as the header
  const g = cloud.toGraphPayload('447700932001', cards(await say(takeaway(), '447700932009', { action: 'browse' }))[0]);
  assert.deepEqual(g.interactive.header, { type: 'image', image: { link: PHOTO } });
});

test('photo cards: owner favourites first; switched off means no cards', async () => {
  const t = takeaway({ ordering: { topPicks: 'wrap' } });
  assert.deepEqual(cards(await say(t, '447700932002', { action: 'browse' })).map((m) => m.headerImage), ['https://cdn.test/wrap.jpg']);
  const off = takeaway({ ordering: { photoCards: false } });
  assert.equal(cards(await say(off, '447700932003', { action: 'browse' })).length, 0);
});

test('menu picture / PDF: uploaded, served publicly by its secret link, sent on Browse and on "see the menu"', async () => {
  const t = takeaway();
  assert.throws(() => saveShopFile(t.id, { mime: 'text/html', buffer: Buffer.from('x') }), /JPG, PNG, WEBP or PDF/);
  const pdf = Buffer.from('%PDF-1.4 test menu');
  const f = saveShopFile(t.id, { mime: 'application/pdf', name: 'Menu.pdf', buffer: pdf });
  tenants.updateTenantSettings(t.id, { ordering: { menuFile: { url: f.url, kind: f.kind, name: f.name } } });
  const s = createApp().listen(0);
  try {
    const path = new URL(f.url).pathname;
    const res = await fetch(`http://127.0.0.1:${s.address().port}${path}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), pdf.toString());
    assert.equal((await fetch(`http://127.0.0.1:${s.address().port}${path.replace(/\/f\/[^/]+\//, '/f/someone-else/')}`)).status, 404, 'only under its own shop');
  } finally { s.close(); }
  const r = await say(t, '447700932004', { action: 'browse' });
  assert.equal(r[0].type, 'document');
  assert.deepEqual(cloud.toGraphPayload('447700932004', r[0]).document, { link: f.url, filename: 'Menu.pdf', caption: r[0].caption });
  for (const q of ['see the menu', 'menu pdf', 'can I see your menu?', 'full menu']) assert.ok(ASKS_FOR_MENU.test(q), q);
  const again = await say(t, '447700932004', 'see the menu');
  assert.equal(again[0].type, 'document', '"see the menu" sends it again');
  assert.ok(!ASKS_FOR_MENU.test('menu'), 'plain "menu" is still the main menu');
});

test('Meta catalogue: Browse opens the WhatsApp catalogue; lists become product cards for items Meta has; the website keeps the normal list', async () => {
  const t = takeaway({ catalogue: { enabled: true, catalogId: '987654321', retailerIds: ['burger', 'shopify_GB_1_wrap-m'] } });
  const r = await say(t, '447700932005', { action: 'browse' });
  assert.equal(r[0].type, 'catalog');
  assert.equal(cloud.toGraphPayload('447700932005', r[0]).interactive.type, 'catalog_message');
  const S = tenants.getTenant(t.id).settings;
  const products = S.store.manual.products.map((p) => ({ ...p, variants: p.variants || [{ id: p.id }] }));
  assert.equal(retailerIdFor(products[0], S.catalogue.retailerIds), 'burger');
  assert.equal(retailerIdFor(products[1], S.catalogue.retailerIds), 'shopify_GB_1_wrap-m');
  assert.equal(retailerIdFor(products[2], S.catalogue.retailerIds), null, 'not in the catalogue → never sent');
  const m = productCardsMessage(S, products, 'Mains');
  const g = cloud.toGraphPayload('447700932005', m);
  assert.equal(g.interactive.type, 'product_list');
  assert.equal(g.interactive.action.catalog_id, '987654321');
  assert.deepEqual(g.interactive.action.sections[0].product_items, [{ product_retailer_id: 'burger' }, { product_retailer_id: 'shopify_GB_1_wrap-m' }]);
  // category list on WhatsApp → product cards
  const cat = await say(t, '447700932005', { action: 'cat:mains' });
  assert.equal(cat.at(-1).type, 'product_list');
  // the website chat can't show Meta's catalogue
  const web = await say(t, 'web:picturesSessionABCDEFG2', { action: 'browse' });
  assert.ok(!web.some((x) => ['catalog', 'product_list'].includes(x.type)));
  assert.ok(web.some((x) => x.type === 'list'));
});

test('catalogue check: reads the ids from Meta (all pages) or explains the error', async () => {
  const t = takeaway({ whatsapp: { phoneNumberId: '111', accessToken: 'tok' }, catalogue: { enabled: true, catalogId: '555' } });
  const pages = [{ data: [{ retailer_id: 'burger' }, { retailer_id: 'wrap-m' }], paging: { next: 'https://graph.test/next' } }, { data: [{ retailer_id: 'chips' }] }];
  const ok = await syncCatalogue(t.id, { fetchFn: async () => new Response(JSON.stringify(pages.shift())) });
  assert.deepEqual(ok, { ok: true, count: 3 });
  assert.deepEqual(tenants.getTenant(t.id).settings.catalogue.retailerIds, ['burger', 'wrap-m', 'chips']);
  const bad = await syncCatalogue(t.id, { fetchFn: async () => new Response(JSON.stringify({ error: { message: 'Missing permission catalog_management' } }), { status: 403 }) });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Assign people/);
  assert.deepEqual(tenants.getTenant(t.id).settings.catalogue.retailerIds, ['burger', 'wrap-m', 'chips'], 'a failed check keeps the last good list');
});
