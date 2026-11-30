/*
 * Menu photo / price list → built-in catalogue. The owner uploads a photo, screenshot or PDF of their menu; the AI
 * copies each item and price exactly as written; the owner checks the list and adds it (nothing is saved until
 * they press Add). Items without a readable price are left out and counted, never guessed.
 */
import { chatCompletion, directConfigured, costMicro } from './ai/direct.js';
import { bumpUsage } from './tenants.js';

export const MAX_MENU_BYTES = 8 * 1024 * 1024;
const slug = (s, max = 40) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max);
const price = (v) => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 && n < 100000 ? Math.round(n * 100) / 100 : null; };

/** Clean what the AI returned into { products, categories, skipped } in the built-in catalogue's shape. */
export function menuToCatalogue(raw, existingIds = []) {
  const used = new Set(existingIds.map(String));
  const categories = [];
  const catIds = new Set();
  const products = [];
  let skipped = 0;
  for (const it of Array.isArray(raw?.items) ? raw.items.slice(0, 300) : []) {
    const title = String(it?.title || it?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const options = (Array.isArray(it?.options) ? it.options : []).map((o) => ({ title: String(o?.name || o?.title || '').trim().slice(0, 40), price: price(o?.price) })).filter((o) => o.title && o.price != null).slice(0, 10);
    const base = price(it?.price) ?? (options.length ? Math.min(...options.map((o) => o.price)) : null);
    if (!title || base == null) { skipped++; continue; }
    const catTitle = String(it?.category || 'Menu').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Menu';
    const category = slug(catTitle) || 'menu';
    if (!catIds.has(category)) { catIds.add(category); categories.push({ id: category, title: catTitle }); }
    let id = slug(title) || 'item';
    for (let n = 2; used.has(id); n++) id = `${slug(title) || 'item'}-${n}`;
    used.add(id);
    const p = { id, title, price: base, category, description: String(it?.description || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
    if (options.length > 1) p.variants = options.map((o, i) => ({ id: `${id}-${slug(o.title, 20) || i + 1}`, title: o.title, price: o.price }));
    products.push(p);
  }
  return { products, categories, skipped };
}

/** Read a menu image or PDF with the AI. → { products, categories, skipped } */
export async function readMenu(tenantId, buffer, mime, { existingIds = [] } = {}) {
  if (!directConfigured()) throw Object.assign(new Error('The AI is not connected, so menus can\'t be read yet. Add products by hand or with a CSV.'), { status: 503 });
  if (!buffer?.length) throw Object.assign(new Error('No file received'), { status: 400 });
  if (buffer.length > MAX_MENU_BYTES) throw Object.assign(new Error('That file is too big (max 8 MB). Try a smaller photo.'), { status: 400 });
  const type = String(mime || '').split(';')[0].toLowerCase();
  const isPdf = type === 'application/pdf';
  if (!isPdf && !/^image\/(jpe?g|png|webp)$/.test(type)) throw Object.assign(new Error('Send a photo (JPG, PNG, WEBP) or a PDF.'), { status: 400 });
  const dataUrl = `data:${type};base64,${buffer.toString('base64')}`;
  const res = await chatCompletion({
    temperature: 0,
    maxTokens: 4000,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'This is a menu or price list from a small business. Copy EVERY item exactly as written. Reply with JSON only: {"items":[{"category":"section heading it is under","title":"item name","price":"price as a number, no currency","description":"short description if written, else empty","options":[{"name":"size/option","price":"number"}]}]}. Use options only when one item has several sizes or versions with their own prices. Never invent an item, a price or a description. If an item has no readable price, still list it with price "".' },
        isPdf ? { type: 'file', file: { filename: 'menu.pdf', file_data: dataUrl } } : { type: 'image_url', image_url: { url: dataUrl } },
      ],
    }],
  });
  bumpUsage(tenantId, 'ai_calls');
  bumpUsage(tenantId, 'ai_tokens', Number(res.usage?.total_tokens) || 0);
  bumpUsage(tenantId, 'ai_cost_micro', costMicro(res.usage));
  const out = String(res.choices?.[0]?.message?.content || '');
  let j;
  try { j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1)); } catch { throw Object.assign(new Error('I couldn\'t read a menu in that file. Try a clearer, straight-on photo.'), { status: 422 }); }
  return menuToCatalogue(j, existingIds);
}
