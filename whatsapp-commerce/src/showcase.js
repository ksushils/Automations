/*
 * Pictures in the chat (WhatsApp ordering and the website chat).
 *
 *  1. Photo cards: when a customer taps Browse, the top picks arrive as cards – photo, name, price and an
 *     "Add" button – before the full list. settings.ordering.photoCards (on unless turned off),
 *     settings.ordering.topPicks = "id1, id2" (empty = the first products that have a photo).
 *  2. Menu picture / PDF: settings.ordering.menuFile = { url, kind: 'image'|'document', name }. Sent first on Browse
 *     and on "see the menu". The owner uploads it in the dashboard; it's stored here (shop_files) and served from
 *     /f/<shop>/<random id>.<ext> so WhatsApp can fetch it.
 *  3. Meta catalogue: settings.catalogue = { enabled, catalogId, retailerIds (cached), syncedAt, lastError }.
 *     On WhatsApp, Browse opens the shop's own WhatsApp catalogue (photos, prices, native cart) and product lists
 *     become WhatsApp product cards. A product is shown only when we found its id in the Meta catalogue (synced
 *     daily and on "Check catalogue"), so a wrong id never breaks a message. Orders from the WhatsApp cart arrive
 *     as `order` messages and are handled by handleNativeCart (engine.js).
 */
import crypto from 'node:crypto';
import express from 'express';
import { getDb } from './db.js';
import { getTenant, updateTenantSettings, listTenants } from './tenants.js';
import { config } from './config.js';
import { money } from './bot/cart.js';

// ---------- files the shop uploads (menu picture / PDF, product photos) ----------
export const FILE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
export const FILE_MAX = 5 * 1024 * 1024; // WhatsApp's limit for images

export function ensureFilesTable() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS shop_files (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    mime TEXT NOT NULL,
    name TEXT,
    data BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

/** Store an upload; returns { id, url, kind }. Throws { status: 400 } for a wrong type or size. */
export function saveShopFile(tenantId, { mime, name, buffer }) {
  const ext = FILE_TYPES[String(mime || '').toLowerCase()];
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (!ext) throw bad('Please upload a JPG, PNG, WEBP or PDF file.');
  if (!buffer?.length) throw bad('The file is empty.');
  if (buffer.length > FILE_MAX) throw bad('That file is over 5 MB – please use a smaller photo or PDF.');
  ensureFilesTable();
  const id = crypto.randomBytes(12).toString('base64url');
  getDb().prepare('INSERT INTO shop_files (id, tenant_id, mime, name, data) VALUES (?, ?, ?, ?, ?)').run(id, tenantId, mime, String(name || '').slice(0, 120) || null, buffer);
  return { id, url: `${config.publicUrl}/f/${encodeURIComponent(tenantId)}/${id}.${ext}`, kind: ext === 'pdf' ? 'document' : 'image', name: String(name || '').slice(0, 120) || `menu.${ext}` };
}

export function deleteShopFile(tenantId, url) {
  const m = String(url || '').match(/\/f\/[^/]+\/([\w-]+)\.\w+$/);
  if (!m) return;
  ensureFilesTable();
  getDb().prepare('DELETE FROM shop_files WHERE id = ? AND tenant_id = ?').run(m[1], tenantId);
}

export function filesRouter() {
  const r = express.Router();
  r.get('/f/:tenantId/:file', (req, res) => {
    const m = String(req.params.file).match(/^([\w-]{8,40})\.(jpg|png|webp|pdf)$/);
    if (!m) return res.sendStatus(404);
    ensureFilesTable();
    const f = getDb().prepare('SELECT mime, name, data FROM shop_files WHERE id = ? AND tenant_id = ?').get(m[1], req.params.tenantId);
    if (!f || FILE_TYPES[f.mime] !== m[2]) return res.sendStatus(404);
    res.set({ 'Content-Type': f.mime, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    if (f.mime === 'application/pdf') res.set('Content-Disposition', `inline; filename="${String(f.name || 'menu.pdf').replace(/[^\w. -]/g, '')}"`);
    res.send(Buffer.from(f.data));
  });
  return r;
}

// ---------- 1. photo cards ----------
export const photoCardsOn = (S) => S?.ordering?.photoCards !== false;
const picks = (S) => String(S?.ordering?.topPicks || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 10);

/** Up to `n` products with a photo: the owner's top picks first, otherwise the first that have one. */
export async function topPicks(store, S, n = 3) {
  const chosen = picks(S);
  let list = chosen.length ? (await Promise.all(chosen.map((id) => store.getProduct(id).catch(() => null)))).filter(Boolean) : [];
  if (list.length < n && !chosen.length) list = await store.searchProducts('', { limit: 30 }).catch(() => []);
  return list.filter((p) => p?.image && p.available !== false && (p.variants || []).some((v) => v.available !== false)).slice(0, n);
}

/** One product as a card: photo on top, name, price, a short description, and an Add (or Choose) button. */
export function photoCard(p, S, { basket = false } = {}) {
  const sym = S.business?.currencySymbol || '£';
  const vs = (p.variants || []).filter((v) => v.available !== false);
  const price = p.compareAtPrice ? `~${money(p.compareAtPrice, sym)}~ *${money(p.price, sym)}*` : `*${money(p.price, sym)}*`;
  const desc = String(p.description || '').replace(/\s+/g, ' ').trim();
  return {
    type: 'buttons',
    headerImage: p.image,
    text: `*${p.title}* – ${price}${desc ? `\n${desc.length > 160 ? `${desc.slice(0, 159)}…` : desc}` : ''}`,
    buttons: vs.length === 1
      ? [{ id: `v:${p.id}|${vs[0].id}`, title: basket ? '➕ Add to basket' : '➕ Add' }, { id: `p:${p.id}`, title: 'ℹ️ Details' }]
      : [{ id: `p:${p.id}`, title: '👉 Choose options' }],
  };
}

// ---------- 2. menu picture / PDF ----------
export const menuFile = (S) => (S?.ordering?.menuFile?.url ? S.ordering.menuFile : null);
export function menuFileMessage(S, caption = '📋 Our full menu. Tap below to order, or just type what you’d like.') {
  const f = menuFile(S);
  if (!f) return null;
  return f.kind === 'document' ? { type: 'document', url: f.url, filename: f.name || 'menu.pdf', caption } : { type: 'image', url: f.url, caption };
}
export const ASKS_FOR_MENU = /^(see|show|send|view|open|get)( me)?( (the|your|ur))? ?(full |whole |food |price )?(menu|price list)( (photo|picture|pic|pdf|card))?[?!.]*$|^(full |whole )?menu (photo|picture|pic|pdf|card)[?!.]*$|^(full|whole) menu[?!.]*$|^menu please[?!.]*$|^can i see (the|your) menu\??$/i;

// ---------- 3. Meta catalogue ----------
export const catalogueOn = (S) => !!(S?.catalogue?.enabled && S.catalogue.catalogId);
/** WhatsApp only: the website chat can't show Meta's catalogue. */
export const catalogueFor = (ctx) => catalogueOn(ctx.S) && !String(ctx.conv?.waId || '').startsWith('web:');

/** The catalogue item for one of our products, among the ids Meta has: exact product / variant id, or Shopify-style "…_<id>". */
export function retailerIdFor(p, ids = []) {
  if (!p || !ids.length) return null;
  const tail = (x) => String(x || '').split('/').pop();
  const want = [...(p.variants || []).map((v) => tail(v.id)), tail(p.id)].filter(Boolean);
  for (const w of want) {
    const hit = ids.find((rid) => rid === w || rid.endsWith(`_${w}`));
    if (hit) return hit;
  }
  return null;
}

/** "View our shop" – opens the WhatsApp catalogue. */
export const catalogueMessage = (S) => ({ type: 'catalog', text: `🛍️ Tap below to see everything from ${S.business?.name || 'us'} with photos and prices. Add what you like to the WhatsApp cart and send it – we’ll take it from there.` });

/** WhatsApp product cards for a list of our products (null when none of them is in the Meta catalogue). */
export function productCardsMessage(S, products, text) {
  const ids = S.catalogue?.retailerIds || [];
  const items = [...new Set(products.map((p) => retailerIdFor(p, ids)).filter(Boolean))].slice(0, 30);
  if (!items.length) return null;
  const header = String(S.business?.name || 'Our products').slice(0, 60);
  return { type: 'product_list', catalogId: String(S.catalogue.catalogId), header, text: String(text || 'Tap a product to see it and add it to your cart.').slice(0, 1024), sections: [{ title: 'Products', items }] };
}

/** Read which items are in the shop's Meta catalogue (the ids we may send). Saves the list or the error. */
export async function syncCatalogue(tenantId, { fetchFn = fetch } = {}) {
  const t = getTenant(tenantId);
  const C = t?.settings?.catalogue || {};
  const token = t?.settings?.whatsapp?.accessToken;
  if (!C.catalogId) return { ok: false, error: 'Add your Meta catalogue ID first.' };
  if (!token) return { ok: false, error: 'Connect WhatsApp first – the catalogue is read with the same Meta access.' };
  const ids = [];
  let url = `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(C.catalogId)}/products?fields=retailer_id&limit=250`;
  try {
    for (let page = 0; url && page < 20; page++) {
      const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error?.message || `Meta said ${res.status}`);
      for (const it of j.data || []) if (it.retailer_id) ids.push(String(it.retailer_id));
      url = j.paging?.next || null;
    }
  } catch (e) {
    const error = /permission|scope|access/i.test(e.message) ? `Meta refused: ${e.message.slice(0, 160)}. Give the WhatsApp system user access to the catalogue (Business Settings → Catalogues → Assign people), then try again.` : `Couldn’t read the catalogue: ${e.message.slice(0, 200)}`;
    updateTenantSettings(tenantId, { catalogue: { lastError: error, checkedAt: new Date().toISOString() } });
    return { ok: false, error };
  }
  const now = new Date().toISOString();
  updateTenantSettings(tenantId, { catalogue: { retailerIds: ids.slice(0, 5000), syncedAt: now, checkedAt: now, lastError: '' } }); // arrays replace, not merge
  return { ok: true, count: ids.length };
}

/** Daily: refresh every shop's catalogue ids (new products appear in the chat without anyone pressing a button). */
export async function runCatalogueSync() {
  let n = 0;
  for (const t of listTenants()) {
    if (!catalogueOn(t.settings) || !t.active) continue;
    await syncCatalogue(t.id).catch((e) => console.warn('[catalogue]', t.id, e.message));
    n++;
  }
  return n;
}
