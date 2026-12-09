import { getDb, json } from '../db.js';
import { bumpUsage, updateTenantSettings, getTenant } from '../tenants.js';
import { money } from './cart.js';
import { quote, validatePromo } from './pricing.js';
import { config } from '../config.js';
import { emailShop } from '../email.js';
import { randomToken } from '../crypto.js';
import { createCheckoutSession } from '../payments/stripe.js';
import { toPlainText, notify, isPhoneId } from '../whatsapp/cloudApi.js';
import { sendHook } from '../hooks.js';
import { orderingState, readyText, answersText, payTrustLine } from './ordering.js';
import { loyaltyCard, afterOrderChange } from '../loyalty.js';
import { rewardReferrer, referralValue } from '../rewards.js';

const PAYMENT_LABELS = { payment_link: 'Pay online', cod: 'Cash on delivery/collection', bank_transfer: 'Bank transfer' };
export const paymentLabel = (m) => PAYMENT_LABELS[m] || m;

function fillLink(template, { total, order }) {
  return String(template).replace(/\{total\}/g, Number(total).toFixed(2)).replace(/\{order\}/g, encodeURIComponent(order || ''));
}

/** Built-in catalogue stock: check availability, decrement, return low-stock lines. */
/**
 * The basket against today's built-in catalogue: lines whose product the owner hid or deleted come out, prices follow
 * the owner's changes (with any paid extras). Mutates the cart; returns what changed, in words, for the customer.
 * (WhatsApp QA round 3: a hidden pizza was still ordered, and old prices were charged after a price change.)
 */
export function refreshManualCart(tenant, cart) {
  if (tenant?.settings?.store?.type !== 'manual' || !Array.isArray(cart)) return [];
  const sym = tenant.settings.business?.currencySymbol || '£';
  const products = tenant.settings.store?.manual?.products || [];
  const changes = [];
  for (let n = cart.length - 1; n >= 0; n--) {
    const line = cart[n];
    const p = products.find((x) => String(x.id) === String(line.productId));
    const v = p && (p.variants || []).length ? p.variants.find((x) => String(x.id) === String(line.variantId)) : null;
    const gone = !p || p.available === false || ((p.variants || []).length && line.variantId && String(line.variantId) !== String(p.id) && !v);
    if (gone) { changes.push(`${line.baseTitle || line.title} is no longer available, so I've taken it out`); cart.splice(n, 1); continue; }
    const extras = (line.extras || []).reduce((s, e) => s + (Number(e.price) || 0), 0);
    const now = Math.round(((Number(v?.price ?? p.price) || 0) + extras) * 100) / 100;
    if (Number.isFinite(now) && now > 0 && Math.abs(now - Number(line.price)) >= 0.005) {
      changes.push(`${line.baseTitle || line.title} is now ${money(now, sym)} (was ${money(line.price, sym)})`);
      line.price = now;
    }
  }
  return changes.reverse();
}

function adjustManualStock(tenant, items) {
  const products = structuredClone(tenant.settings.store?.manual?.products || []);
  const low = [];
  const find = (i) => {
    const p = products.find((x) => String(x.id) === String(i.productId));
    const v = p?.variants?.find((x) => String(x.id) === String(i.variantId));
    return { p, holder: v && v.stock !== undefined && v.stock !== '' && v.stock !== null ? v : p };
  };
  // the same product on two lines (one with a note, one without) counts together (QA round 3: stock 5, ordered 3 + 3)
  const need = new Map();
  for (const i of items) {
    const { p, holder } = find(i);
    if (!p || holder.stock === undefined || holder.stock === '' || holder.stock === null) continue;
    need.set(holder, { title: i.baseTitle || i.title, qty: (need.get(holder)?.qty || 0) + Number(i.quantity || 0) });
  }
  for (const [holder, n] of need) {
    if (Number(holder.stock) < n.qty) throw Object.assign(new Error(`Only ${holder.stock} left of ${n.title}`), { userMessage: `Sorry, we only have ${Math.max(0, Number(holder.stock))} × ${n.title} left. Please update your cart.` });
  }
  let changed = false;
  for (const i of items) {
    const { p, holder } = find(i);
    if (!p || holder.stock === undefined || holder.stock === '' || holder.stock === null) continue;
    holder.stock = Number(holder.stock) - i.quantity;
    changed = true;
    if (holder.stock <= (Number(tenant.settings.ordering?.lowStockAlert) || 0)) low.push({ title: i.title, stock: holder.stock });
  }
  if (changed) updateTenantSettings(tenant.id, { store: { manual: { products } } });
  return low;
}

/** A cancelled order on the built-in catalogue: put its stock back (WhatsApp QA, Dec 2026: 5 → 3, still 3 after cancel). */
export function restockManual(tenant, items, sign = 1) {
  if (tenant?.settings?.store?.type !== 'manual') return;
  const products = structuredClone(tenant.settings.store?.manual?.products || []);
  let changed = false;
  for (const i of Array.isArray(items) ? items : json(items, [])) {
    const p = products.find((x) => String(x.id) === String(i.productId));
    const v = p?.variants?.find((x) => String(x.id) === String(i.variantId));
    const holder = v && v.stock !== undefined && v.stock !== '' && v.stock !== null ? v : p;
    if (!p || holder.stock === undefined || holder.stock === '' || holder.stock === null) continue;
    holder.stock = Math.max(0, Number(holder.stock) + sign * Number(i.quantity || 0));
    changed = true;
  }
  if (changed) updateTenantSettings(tenant.id, { store: { manual: { products } } });
}

export const receiptUrl =(order) => (order?.receipt_token ? `${config.publicUrl}/r/${order.receipt_token}` : null);

/**
 * Create the order in the connected store + our own DB, notify staff, clear the cart.
 * co = { fulfilment, paymentMethod, address, promoCode, slot, note }
 * Returns { order, messages } – messages are what the customer should receive.
 */
export async function placeOrder({ tenant, store, conv, customer, fulfilment, paymentMethod, address, send, promoCode, slot, note, tip, answers }) {
  const S = tenant.settings;
  const sym = S.business.currencySymbol || '£';
  const items = conv.cart.map((i) => ({ ...i }));
  if (!items.length) throw new Error('Cart is empty');
  const open = orderingState(S);
  if (!open.ok) throw Object.assign(new Error(`Ordering ${open.mode}`), { userMessage: open.message, ordering: open.mode });
  const co = conv.data?.checkout || {};
  promoCode ??= co.promoCode;
  const storeCode = co.storeCode || null; // a code made in Shopify / WooCommerce: the store applies it
  slot ??= co.slot;
  note ??= co.note;
  tip ??= co.tip;
  answers ??= co.answers;
  if (open.preorder && !slot) throw Object.assign(new Error('Closed, no slot'), { userMessage: open.message });
  // the basket against today's catalogue (hidden items, new prices): never place it on old facts – say what changed
  const changed = refreshManualCart(tenant, conv.cart);
  if (changed.length) {
    throw Object.assign(new Error('Basket changed'), { userMessage: `Sorry – something changed since you started:\n• ${changed.join('\n• ')}\n\n${conv.cart.length ? 'Tap *View cart* to check the new total, then checkout again.' : 'Your basket is now empty.'}` });
  }
  // a time slot from an old summary that has passed ("Today · 20:00–21:00" from yesterday): pick again
  if (slot && S.ordering?.slots?.enabled) {
    try {
      const { upcomingSlots } = await import('./pricing.js');
      const live = upcomingSlots(S.ordering.slots, { timeZone: S.business.timezone || 'Europe/London', max: 200, ordering: S.ordering });
      const sid = typeof slot === 'object' ? slot?.id : slot;
      if (sid && /^\d{4}-\d{2}-\d{2}\|/.test(sid) && !live.some((x) => x.id === sid)) {
        if (conv.data?.checkout) delete conv.data.checkout.slot;
        throw Object.assign(new Error('Slot gone'), { slotGone: true, userMessage: 'Sorry – that time slot has passed or is no longer available. Please pick a new time.' });
      }
    } catch (e) { if (e.userMessage) throw e; }
  }
  const q = quote(tenant, items, { fulfilment, address, promoCode, tip }, { waId: conv.waId });
  // the code was fine on the summary but not now (a voucher someone else just used, a code's last use): never place it
  // at a higher price without a word (WhatsApp QA round 2, Dec 2026) – say why, drop the code, show the new total
  if (promoCode && !q.promo) {
    const v = validatePromo(tenant, promoCode, { sub: q.subtotal, waId: conv.waId });
    if (conv.data?.checkout) delete conv.data.checkout.promoCode;
    const now = quote(tenant, items, { fulfilment, address, tip }, { waId: conv.waId });
    throw Object.assign(new Error('Promo code no longer valid'), { userMessage: `Sorry – code *${String(promoCode).toUpperCase()}* can't be used any more${v.reason ? ` (${v.reason.replace(/\.$/, '')})` : ''}. Without it your total is *${money(now.total, sym)}*. Tap *View cart* and checkout again to go ahead.` });
  }
  if (q.error === 'no_zone') throw Object.assign(new Error('Address outside delivery zones'), { userMessage: 'Sorry, we don’t deliver to that address yet.' });
  if (q.minOrder && q.subtotal < q.minOrder) throw Object.assign(new Error('Below minimum order'), { userMessage: `Our minimum order${q.zone ? ` for ${q.zone.name}` : ''} is ${money(q.minOrder, sym)}.` });

  const lowStock = store.type === 'manual' ? adjustManualStock(tenant, items) : [];
  // the real date for staff, not "Tomorrow · 12:00–13:00" (QA round 3: "tomorrow" means nothing on the Orders page later)
  const sm = String(slot?.id || '').match(/^(\d{4}-\d{2}-\d{2})\|(.+)$/);
  const slotLabel = sm ? `${new Date(`${sm[1]}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })} · ${sm[2].replace('-', '–')}` : slot?.label || (typeof slot === 'string' ? slot : '');
  const qa = answersText(answers);
  const fullNote = [note && `Note: ${note}`, qa, slotLabel && `${fulfilment === 'pickup' ? 'Collection' : 'Delivery'} slot: ${slotLabel}`, q.promo && `Promo: ${q.promo.code} (-${money(q.discount, sym)})`, storeCode && `Shop discount code: ${storeCode}`, q.tip && `Tip: ${money(q.tip, sym)}`].filter(Boolean).join('\n');
  const fees = [q.serviceFee && { name: q.serviceLabel, amount: q.serviceFee }, q.tip && { name: 'Tip', amount: q.tip }].filter(Boolean);

  const result = await store.createOrder({
    items,
    customer: { name: customer.name || 'WhatsApp customer', phone: isPhoneId(conv.waId) ? conv.waId : '', email: customer.email || '', address: address || '' },
    paymentMethod,
    fulfilment,
    note: fullNote,
    shippingFee: q.deliveryFee,
    discount: q.discount,
    promoCode: q.promo?.code || null,
    storeCode,
    slot: slotLabel || null,
    fees, // service charge and tip: [{ name, amount }]
  });

  const total = Number.isFinite(result.total) && result.total > 0 && store.type !== 'manual' ? result.total : q.total;
  const d = getDb();
  const token = randomToken(16);
  const info = d
    .prepare(
      `INSERT INTO orders (tenant_id, wa_id, store_order_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency, customer_name, address, checkout_url, discount, delivery_fee, service_fee, tip, promo_code, slot, notes, receipt_token)
       VALUES (?, ?, ?, ?, 'new', 'unpaid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(tenant.id, conv.waId, result.orderId, result.orderName, paymentMethod, fulfilment, JSON.stringify(items), total, result.currency || S.business.currency, customer.name || null, address || null, result.checkoutUrl || null, q.discount, q.deliveryFee, q.serviceFee, q.tip, q.promo?.code || storeCode || null, slotLabel || null, [note, qa].filter(Boolean).join('\n') || null, token);
  const localId = Number(info.lastInsertRowid);
  if (conv.data?.reminded) d.prepare('UPDATE orders SET recovered = 1 WHERE id = ?').run(localId);
  const ref = result.orderName || `WA-${localId}`;
  if (!result.orderName) d.prepare('UPDATE orders SET store_order_name = ? WHERE id = ?').run(ref, localId);

  let checkoutUrl = result.checkoutUrl;
  const stripe = S.payments?.stripe;
  // the order is already saved (and stock taken): a Stripe error must not throw now, or "Try again" makes a second
  // order with the basket still full (WhatsApp QA, Dec 2026) – keep the order and the team sends a link by hand
  let payLinkFailed = false;
  if (!checkoutUrl && paymentMethod === 'payment_link' && stripe?.secretKey) try {
    const session = await createCheckoutSession({
      secretKey: stripe.secretKey,
      amount: total,
      currency: result.currency || S.business.currency || 'GBP',
      orderRef: ref,
      description: items.map((i) => `${i.title} × ${i.quantity}`).join(', '),
      successUrl: `${config.publicUrl}/r/${token}?paid=1`,
      cancelUrl: `${config.publicUrl}/r/${token}`,
      metadata: { tenant_id: tenant.id, order_id: String(localId) },
    });
    checkoutUrl = session.url;
    d.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, localId);
  } catch (e) {
    console.error(`[stripe] tenant=${tenant.id} order=${localId}`, e.message);
    payLinkFailed = true;
    d.prepare("UPDATE orders SET notes = TRIM(COALESCE(notes, '') || char(10) || ?) WHERE id = ?").run('⚠️ The payment link could not be created – please send the customer one.', localId);
  }
  if (!checkoutUrl && paymentMethod === 'payment_link' && S.ordering.paymentLinkUrl) checkoutUrl = fillLink(S.ordering.paymentLinkUrl, { total, order: ref });
  if (checkoutUrl !== result.checkoutUrl) d.prepare('UPDATE orders SET checkout_url = ? WHERE id = ?').run(checkoutUrl, localId);

  bumpUsage(tenant.id, 'orders');
  conv.cart = [];
  conv.state = 'idle';
  // only the checkout is cleared: the chat keeps "already greeted / told it's an AI", where they came from (UTM), linked
  // website orders and facts (it used to wipe everything – WhatsApp QA, Dec 2026)
  const { checkout: _co, pending: _p, slotOptions: _s, reminded: _r, lastList: _l, ...keep } = conv.data || {};
  conv.data = { ...keep, lastOrderId: localId, greeted: true };

  const order = getOrder(tenant.id, localId);
  const lines = [
    ...items.map((i) => `• ${i.title} × ${i.quantity}`),
    q.discount ? `• Discount (${q.promo.code}) — -${money(q.discount, sym)}` : null,
    fulfilment === 'delivery' ? `• Delivery — ${q.deliveryFee ? money(q.deliveryFee, sym) : 'FREE'}` : null,
    q.serviceFee ? `• ${q.serviceLabel} — ${money(q.serviceFee, sym)}` : null,
    q.tip ? `• Tip — ${money(q.tip, sym)} 🙏` : null,
  ].filter(Boolean);
  const ready = readyText(S, { fulfilment, slot: slotLabel });
  const refer = referralValue(S) && !String(conv.waId).startsWith('web:') ? `\n\n🎁 Give ${money(referralValue(S), sym)}, get ${money(referralValue(S), sym)}: type *refer* for your friend code.` : '';
  const card = loyaltyCard(tenant, conv.waId);
  const summary = `${lines.join('\n')}\n*Total: ${money(total, sym)}*${slotLabel ? `\n🕒 ${slotLabel}` : ''}${ready ? `\n${ready}` : ''}${card ? `\n\n${card}\n_This order adds a stamp once it's paid or collected._` : ''}${refer}`;
  const receipt = `\n🧾 Receipt: ${receiptUrl(order)}`;
  const messages = [];
  if (fulfilment === 'online_checkout' && checkoutUrl) {
    messages.push({ type: 'cta', text: `🛒 Your basket is ready!\n\n${items.map((i) => `• ${i.title} × ${i.quantity}`).join('\n')}\n*Subtotal: ${money(total, sym)}*\n\nTap below to choose delivery and pay securely on our website.`, buttonText: 'Checkout', url: checkoutUrl });
  } else if (paymentMethod === 'payment_link' && checkoutUrl) {
    const trust = payTrustLine({ stripe: !result.checkoutUrl && !!stripe?.secretKey, store: store.type });
    messages.push({ type: 'cta', text: `✅ Order *${ref}* created!\n\n${summary}\n\nTap *Pay now* to pay. Your order is confirmed as soon as payment is received.\n${trust}`, buttonText: 'Pay now', url: checkoutUrl });
  } else if (paymentMethod === 'payment_link') {
    messages.push({ type: 'text', text: `✅ Order *${ref}* received!\n\n${summary}\n\n${payLinkFailed ? "We couldn't create your payment link just now, so our team will send it to you here shortly." : 'Our team will send you a payment link here shortly.'} Your order is confirmed once it's paid.${receipt}` });
  } else if (paymentMethod === 'bank_transfer') {
    messages.push({ type: 'text', text: `✅ Order *${ref}* received!\n\n${summary}\n\nPlease transfer *${money(total, sym)}* to:\n${S.ordering.bankDetails || '(bank details will be sent by our team)'}\nReference: *${ref}*\n\nReply here with a screenshot once paid.${receipt}` });
  } else {
    const how = fulfilment === 'pickup' ? `collection${S.ordering.pickupAddress ? ` from ${S.ordering.pickupAddress}` : ''}` : 'delivery';
    messages.push({ type: 'text', text: `✅ Order *${ref}* confirmed!\n\n${summary}\n\nPayment: ${paymentLabel(paymentMethod)} on ${how}. We'll message you here with updates. Thank you! 🙏${receipt}` });
  }
  const decided = getDb().prepare('SELECT 1 FROM consents WHERE tenant_id = ? AND wa_id = ? LIMIT 1').get(tenant.id, conv.waId);
  messages.push({ type: 'buttons', text: 'Anything else?', buttons: [{ id: 'status', title: '📦 Order status' }, { id: 'browse', title: '🛍️ Keep shopping' }, ...(decided ? [] : [{ id: 'subscribe', title: '🔔 Get offers' }])] });

  notifyStaff(tenant, order, send, { lowStock }).catch((e) => console.error('[notify]', e.message));
  return { order, messages };
}

export async function notifyStaff(tenant, order, send, { lowStock = [], text: customText, event = 'order.created' } = {}) {
  const S = tenant.settings;
  const sym = S.business.currencySymbol || '£';
  const web = String(order.wa_id || '').startsWith('web:');
  const text = customText || `🛒 *New ${web ? 'website chat' : 'WhatsApp'} order ${order.store_order_name}*\nCustomer: ${order.customer_name || ''}${web ? '' : ` (+${order.wa_id})`}\n${order.items.map((i) => `• ${i.title} × ${i.quantity}`).join('\n')}${order.discount ? `\nDiscount ${order.promo_code}: -${money(order.discount, sym)}` : ''}${order.service_fee ? `\nService charge: ${money(order.service_fee, sym)}` : ''}${order.tip ? `\nTip: ${money(order.tip, sym)}` : ''}\nTotal: ${money(order.subtotal, sym)}\n${order.fulfilment}${order.address ? `: ${order.address}` : ''}${order.slot ? `\nSlot: ${order.slot}` : ''}${order.notes ? `\nNote: ${order.notes}` : ''}\nPayment: ${paymentLabel(order.payment_method)}${lowStock.length ? `\n\n⚠️ Low stock: ${lowStock.map((l) => `${l.title} (${l.stock} left)`).join(', ')}` : ''}`;
  const jobs = [];
  const staffTpl = S.notifications?.templates?.staffAlert;
  for (const staff of S.notifications?.staffWaIds || []) {
    const to = String(staff).replace(/\D/g, '');
    if (send && to !== order.wa_id) jobs.push(notify(tenant, to, { type: 'text', text }, staffTpl ? { name: staffTpl, params: [text.replace(/\*/g, '').replace(/\n+/g, ' · ').slice(0, 900)] } : null, send).catch((e) => console.error('[notify staff]', e.message)));
  }
  const subject = event === 'order.paid' ? `Paid: order ${order.store_order_name} (${money(order.subtotal, sym)})` : `New order ${order.store_order_name}: ${money(order.subtotal, sym)}`;
  jobs.push(emailShop(tenant, subject, text, { button: 'See the order' }).catch((e) => console.error('[notify email]', e.message)));
  jobs.push(sendHook(tenant, event, order)); // webhook (Zapier / Make / n8n) and Google Sheet, when set
  await Promise.all(jobs);
}

const mapOrder = (r) => r && { ...r, items: json(r.items, []) };

export function getOrder(tenantId, id) {
  return mapOrder(getDb().prepare('SELECT * FROM orders WHERE tenant_id = ? AND id = ?').get(tenantId, id));
}

/**
 * This chat's orders: the ones placed in it, plus orders placed on the order page it handed over to
 * (website chat → "Checkout ↗" → order saved under the phone number typed there; linked back in conv.data.webOrders).
 */
export function ordersFor(tenantId, conv, { limit = 5, view = false } = {}) {
  const own = listOrders(tenantId, { waId: conv.waId, limit });
  // view: also orders this chat may only LOOK at (shown after the mobile number on them was typed) – never change
  const linked = [...(conv.data?.webOrders || []), ...(view ? conv.data?.viewOrders || [] : [])].map((id) => getOrder(tenantId, Number(id))).filter((o) => o && !own.some((x) => x.id === o.id));
  return [...own, ...linked].sort((a, b) => b.id - a.id).slice(0, limit);
}
export const ownsOrder = (conv, o) => !!o && (o.wa_id === conv.waId || (conv.data?.webOrders || []).map(Number).includes(Number(o.id)));

/** "WA-8", "wa8", "#8", "8", "order 008" all name order WA-8 (letters must match when given). */
export function sameOrderRef(name, ref) {
  const n = String(name || '').toLowerCase(), r = String(ref || '').toLowerCase().replace(/^order\s*/, '');
  const digits = (s) => s.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  if (!digits(r) || digits(n) !== digits(r)) return false;
  const letters = (s) => s.replace(/[^a-z]/g, '');
  return !letters(r) || letters(r) === letters(n);
}

export function listOrders(tenantId,{ waId, limit = 50, offset = 0, status } = {}) {
  const where = ['tenant_id = ?'];
  const args = [tenantId];
  if (waId) { where.push('wa_id = ?'); args.push(waId); }
  if (status) { where.push('status = ?'); args.push(status); }
  return getDb().prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset).map(mapOrder);
}

// paid, or a cash order completed/delivered – the same rule as results and the stamp card
const counts = (o) => o && o.status !== 'cancelled' && (o.payment_status === 'paid' || (o.payment_method === 'cod' && ['completed', 'delivered'].includes(o.status)));

export function updateOrder(tenantId, id, { status, payment_status, notes }) {
  const o = getOrder(tenantId, id);
  if (!o) return null;
  const paidNow = payment_status === 'paid' && o.payment_status !== 'paid';
  getDb()
    .prepare(`UPDATE orders SET status = ?, payment_status = ?, notes = ?, paid_at = CASE WHEN ? THEN datetime('now') ELSE paid_at END, updated_at = datetime('now') WHERE id = ?`)
    .run(status ?? o.status, payment_status ?? o.payment_status, notes ?? o.notes, paidNow ? 1 : 0, id);
  if (status === 'cancelled' && o.status !== 'cancelled') { try { restockManual(getTenant(tenantId), o.items); } catch (e) { console.warn('[restock]', e.message); } }
  // staff un-cancel it: the stock goes out again (QA round 2: cancel, un-cancel, cancel took 4 to 7)
  if (o.status === 'cancelled' && status && status !== 'cancelled') { try { restockManual(getTenant(tenantId), o.items, -1); } catch (e) { console.warn('[restock]', e.message); } }
  const after = getOrder(tenantId, id);
  if (!counts(o) && counts(after)) {
    afterOrderChange(tenantId, after.wa_id); // a stamp-card stamp: maybe a full card
    rewardReferrer(tenantId, after.id).catch((e) => console.warn('[referral]', e.message)); // a friend's first order
  }
  return after;
}

export function findOrderByReceipt(token) {
  return mapOrder(getDb().prepare('SELECT * FROM orders WHERE receipt_token = ?').get(String(token || '')));
}

export function findOrderByStoreId(tenantId, storeOrderId) {
  return mapOrder(getDb().prepare('SELECT * FROM orders WHERE tenant_id = ? AND (store_order_id = ? OR store_order_id LIKE ?) ORDER BY id DESC LIMIT 1').get(tenantId, String(storeOrderId), `%/${storeOrderId}`));
}

export const STATUS_TEXT = {
  new: 'received 📝',
  confirmed: 'confirmed ✅',
  preparing: 'being prepared 👩‍🍳',
  shipped: 'on its way 🚚',
  ready: 'ready for collection 🛍️',
  delivered: 'delivered 📦',
  completed: 'completed ✅',
  cancelled: 'cancelled ❌',
};

/** Order status update to the customer, with the order_update template outside the 24h window. */
export function sendOrderUpdate(tenant, order, send) {
  const tpl = tenant.settings.notifications?.templates?.orderUpdate;
  return notify(tenant, order.wa_id, orderUpdateMessage(tenant, order), tpl ? { name: tpl, params: [(order.customer_name || 'there').split(' ')[0], order.store_order_name, (STATUS_TEXT[order.status] || order.status).replace(/[^\w\s]/g, '').trim()] } : null, send);
}

export function orderUpdateMessage(tenant, order) {
  const sym = tenant.settings.business.currencySymbol || '£';
  return {
    type: 'text',
    text: `Update on your order *${order.store_order_name}*: it is now *${STATUS_TEXT[order.status] || order.status}*.${order.payment_status === 'paid' ? '\nPayment received — thank you!' : ''}\nTotal: ${money(order.subtotal, sym)}${receiptUrl(order) && order.status !== 'cancelled' ? `\n📍 Track it: ${receiptUrl(order)}` : ''}`,
  };
}

export { toPlainText };
