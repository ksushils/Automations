/**
 * Built-in catalogue (no external store) – for small sellers like Take.App users.
 * Products live in tenant settings: store.manual.products = [{id,title,price,description,image,category,variants?:[{id,title,price}]}]
 * Orders are kept in this system's dashboard only.
 */
/** Edit distance with swaps (Damerau–Levenshtein, optimal string alignment), stopping early past max. */
export function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
/** A typed word close enough to a word of the title (1 slip up to 6 letters, 2 from 7), or to the title without spaces. */
export function typoMatch(word, title) {
  const w = word.toLowerCase().replace(/s$/, '');
  const allowed = w.length >= 7 ? 2 : 1;
  const tw = String(title).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 3);
  const joined = tw.join('');
  return tw.some((x) => editDistance(w, x.replace(/s$/, ''), allowed) <= allowed) || (w.length >= 6 && editDistance(w, joined.slice(0, w.length + 1), allowed) <= allowed);
}

export function manualStore(settings, { currency = 'GBP' } = {}) {
  const inStock = (n) => n === undefined || n === null || n === '' || Number(n) > 0;
  const norm = (p) => withAvail({
    id: String(p.id),
    title: p.title,
    description: p.description || '',
    image: p.image || null,
    url: p.url || null,
    currency,
    price: Number(p.price || 0),
    compareAtPrice: Number(p.compareAtPrice) > Number(p.price) ? Number(p.compareAtPrice) : null,
    // owner-confirmed only (src/diet.js): ['vegan', 'vegetarian', 'gluten-free', 'halal'…] and the 14 UK allergens it contains
    dietary: Array.isArray(p.dietary) ? p.dietary.map((d) => String(d).toLowerCase().trim()).filter(Boolean) : [],
    allergens: Array.isArray(p.allergens) ? p.allergens.map((a) => String(a).toLowerCase().trim()).filter(Boolean) : null,
    variants: (p.variants?.length ? p.variants : [{ id: String(p.id), title: p.title, price: p.price, stock: p.stock }]).map((v) => ({
      id: String(v.id), title: v.title, price: Number(v.price ?? p.price), available: v.available !== false && inStock(v.stock ?? p.stock), stock: v.stock ?? p.stock,
    })),
  });
  function withAvail(p) {
    p.available = p.variants.some((v) => v.available);
    return p;
  }
  const products = () => (settings.products || []).filter((p) => p.available !== false).map(norm);
  const raw = () => settings.products || [];
  return {
    type: 'manual',
    async testConnection() { return { ok: true, products: raw().length }; },
    async searchProducts(q, { limit = 10 } = {}) {
      const words = String(q || '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter((w) => w.length > 1);
      const all = products();
      if (!words.length) return all.slice(0, limit);
      const exact = all
        .map((p) => ({ p, score: words.reduce((s, w) => s + (p.title.toLowerCase().includes(w) || p.title.toLowerCase().includes(w.replace(/s$/, '')) ? 3 : 0) + (p.description.toLowerCase().includes(w) ? 1 : 0), 0) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.p);
      if (exact.length) return exact;
      // nothing matched: allow small typos ("margarita", "peperoni", "chiken", "cocacola") – WhatsApp QA, Dec 2026
      return all
        .map((p) => ({ p, score: words.filter((w) => w.length >= 4).reduce((s, w) => s + (typoMatch(w, p.title) ? 3 : 0), 0) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.p);
    },
    async listCategories() {
      const used = new Set(raw().map((p) => String(p.category || 'general')));
      return (settings.categories || []).filter((c) => used.has(String(c.id)));
    },
    async productsInCategory(id, { limit = 10 } = {}) {
      const ids = new Set(raw().filter((p) => String(p.category || 'general') === String(id)).map((p) => String(p.id)));
      return products().filter((p) => ids.has(p.id)).slice(0, limit);
    },
    async getProduct(id) { return products().find((p) => p.id === String(id)) || null; },
    async createOrder({ items, paymentMethod, shippingFee = 0 }) {
      const total = Math.round((items.reduce((s, i) => s + i.price * i.quantity, 0) + shippingFee) * 100) / 100;
      return { orderId: null, orderName: null, checkoutUrl: null, total, currency, paymentMethod };
    },
    async getOrderStatus() { return null; },
  };
}
