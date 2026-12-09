/*
 * Returns and refunds, asked for in the chat the way a website's "Start a return" page works:
 *   "I want to return my order" → which order → which item(s) → why → anything to add → request logged, team told.
 * The team approves / refuses / marks it refunded on the dashboard's Orders page; the customer is told in the chat.
 * Nothing is refunded automatically – money only moves when a person decides.
 * settings.returns = { enabled (default on when the shop sells in the chat), days: 30 (0 = no window), policy: "…" }
 */
import { getDb } from './db.js';
import { getOrder, ordersFor, ownsOrder, sameOrderRef } from './bot/orders.js';
import { tellTeam } from './extras.js';
import { notify, waLabel } from './whatsapp/cloudApi.js';

export const REASONS = [
  ['damaged', '💔 Damaged or faulty'],
  ['wrong', '🔀 Wrong item sent'],
  ['notdescribed', '📏 Not as described'], // a list row title is 24 characters at most ("Doesn't fit / not as…" was cut)
  ['missing', '❓ Something missing'],
  ['mind', '🙅 Changed my mind'],
  ['other', '✏️ Something else'],
];
export const RETURN_INTENT = /\b(i (?:want|need|would like|'d like|wanna) (?:to )?(?:return|send (?:it|this|them|something) back|exchange|get a refund|a refund)|(?:start|make|request|open|raise) a (?:return|refund)|return (?:my|this|an?|the) (?:order|item|parcel)|refund (?:my|for my) order|how do i (?:return|get a refund|send (?:it|this) back))\b/i;

export const returnsOn = (S) => S.store?.type !== 'none' && S.returns?.enabled !== false;

export function ensureTable(db = getDb()) {
  db.exec(`CREATE TABLE IF NOT EXISTS return_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    wa_id TEXT NOT NULL,
    order_id INTEGER,
    order_ref TEXT,
    items TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'requested',
    reply TEXT,
    outside_window INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_returns_tenant ON return_requests(tenant_id, status);`);
}

/** Days since the order, against the shop's window. */
export function outsideWindow(S, order, now = new Date()) {
  const days = Number(S.returns?.days ?? 0);
  if (!days || !order?.created_at) return false;
  const at = Date.parse(String(order.created_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(order.created_at) ? '' : 'Z'));
  return Number.isFinite(at) && now - at > days * 86400000;
}

export function createReturn(tenant, { waId, order = null, orderRef = '', items = [], reason, note = '' }) {
  ensureTable();
  const outside = outsideWindow(tenant.settings, order);
  const id = Number(getDb().prepare('INSERT INTO return_requests (tenant_id, wa_id, order_id, order_ref, items, reason, note, outside_window) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tenant.id, waId, order?.id ?? null, String(order?.store_order_name || orderRef || '').slice(0, 60), JSON.stringify(items.slice(0, 20)), reason, String(note || '').slice(0, 500) || null, outside ? 1 : 0).lastInsertRowid);
  return { id, ref: `R-${id}`, outside };
}

export function listReturns(tenantId, { status, limit = 50 } = {}) {
  ensureTable();
  const rows = status
    ? getDb().prepare('SELECT * FROM return_requests WHERE tenant_id = ? AND status = ? ORDER BY id DESC LIMIT ?').all(tenantId, status, limit)
    : getDb().prepare('SELECT * FROM return_requests WHERE tenant_id = ? ORDER BY id DESC LIMIT ?').all(tenantId, limit);
  return rows.map((r) => ({ ...r, ref: `R-${r.id}`, items: JSON.parse(r.items || '[]'), reasonLabel: (REASONS.find((x) => x[0] === r.reason) || [, r.reason])[1] }));
}

const DECISION = {
  approved: (r, msg) => `✅ Good news: your return *${r}* is approved.${msg ? `\n${msg}` : "\nWe'll be in touch with how to send it back."}`,
  refused: (r, msg) => `About your return *${r}*: we're sorry, we can't accept this one.${msg ? `\n${msg}` : ''}\nReply here if you'd like to talk to the team.`,
  refunded: (r, msg) => `💷 Your refund for return *${r}* has been made.${msg ? `\n${msg}` : ''} It can take a few days to show in your account.`,
  received: (r, msg) => `📦 We've received the items for return *${r}*.${msg ? `\n${msg}` : " We'll let you know when it's sorted."}`,
};

/** The team's decision, told to the customer in the chat. */
export async function decideReturn(tenant, id, { status, message = '' }, send) {
  ensureTable();
  if (!DECISION[status]) throw Object.assign(new Error('status must be approved, refused, received or refunded'), { status: 400 });
  const r = getDb().prepare('SELECT * FROM return_requests WHERE tenant_id = ? AND id = ?').get(tenant.id, Number(id));
  if (!r) return null;
  const msg = String(message || '').trim().slice(0, 500);
  getDb().prepare("UPDATE return_requests SET status = ?, reply = ?, updated_at = datetime('now') WHERE id = ?").run(status, msg || null, r.id);
  let notified = false;
  try {
    const how = await notify(tenant, r.wa_id, { type: 'text', text: DECISION[status](`R-${r.id}`, msg) }, null, ...(send ? [send] : []));
    notified = how === 'outside_window' ? 'the customer last messaged over 24 hours ago, so WhatsApp only allows a template – please contact them directly' : true;
  } catch (e) { notified = e.message; }
  return { ...r, status, reply: msg, notified };
}

// ---------- the chat steps ----------
const sym = (ctx) => ctx.S.business.currencySymbol || '£';

export function startReturn(ctx) {
  if (!returnsOn(ctx.S)) return false;
  const orders = ordersFor(ctx.tenant.id, ctx.conv, { limit: 8 }).filter((o) => o.status !== 'cancelled').slice(0, 5);
  ctx.conv.data.ret = {};
  const policy = ctx.S.returns?.policy ? `${String(ctx.S.returns.policy).slice(0, 300)}\n\n` : '';
  // "I want to return order WA-1": the number is already there – go straight to it (Grok round 9: it asked again)
  const given = String(ctx.event?.text || '').match(/\b([a-z]{1,4}-\d{1,7})\b|#(\d{2,7})\b/i);
  if (given && ctx.event?.kind === 'text') { ctx.conv.state = 'return_ref'; returnText(ctx, given[1] || `#${given[2]}`); return true; }
  if (!orders.length) {
    ctx.conv.state = 'return_ref';
    ctx.reply({ type: 'buttons', text: `${policy}↩️ Happy to help with a return. What's your order number? It's on your receipt (for example *WA-12*).`, buttons: [{ id: 'menu', title: 'Cancel' }] });
    return true;
  }
  ctx.conv.state = 'idle';
  ctx.reply({ type: 'list', text: `${policy}↩️ Happy to help with a return. Which order is it?`, button: 'Choose order', sections: [{ title: 'Your orders', rows: [
    ...orders.map((o) => ({ id: `rto:${o.id}`, title: String(o.store_order_name || `#${o.id}`).slice(0, 24), description: `${String(o.created_at).slice(0, 10)} · ${sym(ctx)}${Number(o.subtotal).toFixed(2)} · ${o.items.map((i) => i.title).join(', ')}`.slice(0, 72) })),
    { id: 'rto:other', title: 'Another order', description: 'One that isn\'t listed here' },
  ] }] });
  return true;
}

function askReason(ctx) {
  ctx.conv.state = 'idle';
  return ctx.reply({ type: 'list', text: 'What\'s the reason for the return?', button: 'Choose a reason', sections: [{ title: 'Reason', rows: REASONS.map(([id, title]) => ({ id: `rtr:${id}`, title: title.slice(0, 24) })) }] });
}

export function returnAction(ctx, cmd, arg) {
  const R = (ctx.conv.data.ret ||= {});
  if (cmd === 'ret') return startReturn(ctx) || ctx.reply({ type: 'buttons', text: 'For a return, our team will help you.', buttons: [{ id: 'human', title: '🙋 Talk to a person' }] });
  if (cmd === 'rto') {
    if (arg === 'other') { ctx.conv.state = 'return_ref'; return ctx.reply({ type: 'buttons', text: "What's the order number? It's on your receipt (for example *WA-12*).", buttons: [{ id: 'menu', title: 'Cancel' }] }); }
    const o = getOrder(ctx.tenant.id, Number(arg));
    if (!ownsOrder(ctx.conv, o)) return ctx.reply({ type: 'text', text: "I couldn't find that order. Type *human* and our team will help." });
    // nothing to send back yet (QA round 3: a cancelled order and a just-placed one both became return requests)
    const ref = o.store_order_name || '#' + o.id;
    if (o.status === 'cancelled') { ctx.conv.state = 'idle'; return ctx.reply({ type: 'buttons', text: `Order *${ref}* was cancelled, so there's nothing to return.${o.payment_status === 'paid' ? ' If you paid for it, our team will sort the refund – tap below.' : ''}`, buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'menu', title: '🏠 Menu' }] }); }
    if (['new', 'confirmed', 'preparing'].includes(o.status)) { ctx.conv.state = 'idle'; return ctx.reply({ type: 'buttons', text: `Order *${ref}* hasn't reached you yet, so it can't be returned. Want to change or cancel it instead?`, buttons: [{ id: `status:${o.id}`, title: '📦 Order status' }, { id: 'human', title: '🙋 Talk to a person' }] }); }
    R.orderId = o.id; R.items = [];
    if (o.items.length > 1) {
      return ctx.reply({ type: 'list', text: `Which item from *${o.store_order_name || '#' + o.id}*?`, button: 'Choose item', sections: [{ title: 'Items', rows: [
        ...o.items.slice(0, 9).map((i, n) => ({ id: `rti:${n}`, title: String(i.title).slice(0, 24), description: `× ${i.quantity}` })),
        { id: 'rti:all', title: 'All items' },
      ] }] });
    }
    R.items = o.items.map((i) => ({ title: i.title, quantity: i.quantity }));
    return askReason(ctx);
  }
  if (cmd === 'rti') {
    const o = R.orderId && getOrder(ctx.tenant.id, R.orderId);
    if (!o) return startReturn(ctx);
    R.items = arg === 'all' ? o.items.map((i) => ({ title: i.title, quantity: i.quantity })) : [o.items[Number(arg)]].filter(Boolean).map((i) => ({ title: i.title, quantity: i.quantity }));
    if (!R.items.length) return returnAction(ctx, 'rto', String(o.id)); // a tap from an old list: ask again, never a return with no items
    return askReason(ctx);
  }
  if (cmd === 'rtr') {
    if (!REASONS.some((x) => x[0] === arg)) return askReason(ctx);
    R.reason = arg;
    ctx.conv.state = 'return_note';
    const ask = ['damaged', 'wrong', 'missing'].includes(arg) ? 'Sorry about that! Please tell us briefly what\'s wrong (a photo helps too – you can send one after).' : 'Anything you\'d like to add? Type it, or tap Skip.';
    return ctx.reply({ type: 'buttons', text: ask, buttons: [{ id: 'rtn:skip', title: '➡️ Skip' }] });
  }
  if (cmd === 'rtn') return finishReturn(ctx, '');
  return ctx.reply({ type: 'text', text: 'Type *return* to start again.' });
}

/** Typed while in a return step: the order number, or the note. */
export function returnText(ctx, text) {
  const R = (ctx.conv.data.ret ||= {});
  if (ctx.conv.state === 'return_ref') {
    const ref = String(text).replace(/^\s*order\s*/i, '').replace(/[^\w#-]/g, '').slice(0, 30);
    // one of this chat's own orders after all ("WA-8"): go on to the item step
    const mine = ordersFor(ctx.tenant.id, ctx.conv, { limit: 20 }).find((o) => sameOrderRef(o.store_order_name, ref));
    if (mine) return returnAction(ctx, 'rto', String(mine.id));
    if (!/\d/.test(ref)) return ctx.reply({ type: 'buttons', text: "Please type the order number – it's on your receipt (for example *WA-12*).", buttons: [{ id: 'menu', title: 'Cancel' }] });
    // someone else's order here – never a return request (unknown numbers still go to the team, flagged as typed)
    // and never a hint whose it is (QA round 3: a stranger's "WA-4" was sent to the team as a return)
    let known = getDb().prepare('SELECT store_order_name FROM orders WHERE tenant_id = ? ORDER BY id DESC LIMIT 2000').all(ctx.tenant.id).some((o) => sameOrderRef(o.store_order_name, ref));
    // a number in this shop's own style ("WA-1") that isn't in its orders: made up or mistyped – every order of the
    // built-in shop is here, so it can't be returned (Grok round 9). Other styles ("#2051") may be from elsewhere.
    const own = getDb().prepare('SELECT store_order_name FROM orders WHERE tenant_id = ? ORDER BY id DESC LIMIT 1').get(ctx.tenant.id)?.store_order_name || 'WA-1';
    const prefix = (s) => String(s).toLowerCase().replace(/[^a-z]/g, '');
    if (!known && ctx.S.store?.type === 'manual' && prefix(ref) && prefix(ref) === prefix(own)) known = true;
    if (known) {
      return ctx.reply({ type: 'buttons', text: `I can't find order *${ref}* for this number. Please check the number on your receipt, or talk to our team.`, buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'menu', title: 'Cancel' }] });
    }
    R.orderRef = ref; R.items = [];
    return askReason(ctx);
  }
  return finishReturn(ctx, text);
}

function finishReturn(ctx, note) {
  const R = ctx.conv.data.ret || {};
  if (!R.reason) return startReturn(ctx);
  const order = R.orderId ? getOrder(ctx.tenant.id, R.orderId) : null;
  // the same order asked about again while the first request is still open: point to it, don't make a second one
  // (WhatsApp QA round 2: R-2 and R-3 for one order)
  ensureTable();
  const refKey = String(order?.store_order_name || R.orderRef || '').toLowerCase();
  const open = getDb().prepare("SELECT id FROM return_requests WHERE tenant_id = ? AND wa_id = ? AND status = 'requested' AND (order_id = ? OR (order_id IS NULL AND lower(order_ref) = ?)) ORDER BY id DESC LIMIT 1")
    .get(ctx.tenant.id, ctx.conv.waId, order?.id ?? -1, refKey || '\u0000');
  if (open) {
    delete ctx.conv.data.ret;
    ctx.conv.state = 'idle';
    if (note) getDb().prepare("UPDATE return_requests SET note = TRIM(COALESCE(note, '') || ' · ' || ?), updated_at = datetime('now') WHERE id = ?").run(String(note).slice(0, 300), open.id);
    return ctx.reply({ type: 'buttons', text: `You already have return request *R-${open.id}* open for this order – the team will reply here.${note ? ' I’ve added your message to it.' : ''}`, buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'menu', title: '🏠 Menu' }] });
  }
  const { ref, outside } = createReturn(ctx.tenant, { waId: ctx.conv.waId, order, orderRef: R.orderRef, items: R.items || [], reason: R.reason, note });
  delete ctx.conv.data.ret;
  ctx.conv.state = 'idle';
  const days = Number(ctx.S.returns?.days || 0);
  const who = ctx.customer?.name || waLabel(ctx.conv.waId, { web: 'Website visitor' });
  const what = (R.items || []).map((i) => `${i.title} × ${i.quantity}`).join(', ') || 'the order';
  tellTeam(ctx.tenant, `↩️ Return request ${ref}`, `${who} · order ${order?.store_order_name || R.orderRef || '?'}\n${what}\nReason: ${(REASONS.find((x) => x[0] === R.reason) || [, R.reason])[1]}${note ? `\n"${String(note).slice(0, 300)}"` : ''}${outside ? `\n⚠️ Outside your ${days}-day window` : ''}${!order && R.orderRef ? '\n⚠️ Order number typed by the customer – it isn’t one of this chat’s orders, so check it before any refund.' : ''}\nDecide on the Orders page.`, ctx.rawSend);
  return ctx.reply({ type: 'buttons', text: `✅ Return request *${ref}* sent to the team.${outside ? `\nThis order is older than our ${days}-day returns window, so the team will check what we can do.` : ''}\nThey'll reply here with what happens next – usually within a working day.`, buttons: [{ id: 'menu', title: '🏠 Menu' }] });
}
