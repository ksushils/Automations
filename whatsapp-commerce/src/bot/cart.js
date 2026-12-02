export const MAX_QTY = 99;

export function addToCart(cart, item) {
  const qty = Math.max(1, Math.min(MAX_QTY, Math.floor(Number(item.quantity) || 1)));
  // the same product with different paid extras is a separate line ("Pizza + cheese" and "Pizza + olives")
  // …and so is the same product with a different request ("no onions")
  const key = (x) => `${(x.extras || []).map((e) => `${e.group}:${e.name}`).sort().join('|')}#${x.note || ''}`;
  const existing = cart.find((i) => i.productId === item.productId && i.variantId === item.variantId && key(i) === key(item));
  if (existing) existing.quantity = Math.min(MAX_QTY, existing.quantity + qty);
  else cart.push({ productId: item.productId, variantId: item.variantId, title: item.title, price: Number(item.price) || 0, quantity: qty, ...(item.extras?.length ? { extras: item.extras.map((e) => ({ group: e.group, name: e.name, price: Number(e.price) || 0 })) } : {}) });
  return cart;
}

export const ITEM_NOTE_MAX = 140;
/** The request on one basket line ("no onions", "well done"). Shown in the line's title, so every receipt, alert,
 *  kitchen ticket and store order carries it. An empty text, "none" or "remove" clears it. → the line, or null. */
export function setItemNote(cart, index, text) {
  const line = cart[index];
  if (!line) return null;
  const base = line.baseTitle || line.title;
  const note = String(text || '').replace(/\s+/g, ' ').trim().slice(0, ITEM_NOTE_MAX);
  if (!note || /^(none|no note|remove|clear|delete)$/i.test(note)) { delete line.note; delete line.baseTitle; line.title = base; return line; }
  line.note = note;
  line.baseTitle = base;
  line.title = `${base} (📝 ${note})`;
  return line;
}

export function removeFromCart(cart, index) {
  if (index >= 0 && index < cart.length) cart.splice(index, 1);
  return cart;
}

export const subtotal = (cart) => Math.round(cart.reduce((s, i) => s + i.price * i.quantity, 0) * 100) / 100;

export const money = (n, symbol = '£') => `${symbol}${Number(n || 0).toFixed(2)}`;

export function formatCart(cart, symbol) {
  if (!cart.length) return 'Your cart is empty.';
  const lines = cart.map((i, n) => `${n + 1}. ${i.title} × ${i.quantity} — ${money(i.price * i.quantity, symbol)}`);
  return `${lines.join('\n')}\n\n*Subtotal: ${money(subtotal(cart), symbol)}*`;
}

export function deliveryFee(ordering, fulfilment, sub) {
  if (fulfilment !== 'delivery') return 0;
  const fee = Number(ordering.deliveryFee) || 0;
  const freeOver = Number(ordering.freeDeliveryOver) || 0;
  return freeOver > 0 && sub >= freeOver ? 0 : fee;
}
