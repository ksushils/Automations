import { randomUUID } from 'node:crypto';
import { getStore } from '../stores/index.js';
import { emergencyNotice, shouldSendNotice, hasCardNumber, CARD_WARNING } from '../safety.js';
import { LEAD_STATES, leadAction, leadText, leadOffer, leadSettings, topicSummary } from '../leads.js';
import { reorderOffer, reorder, claimHandoff, forgetMemory, rememberFacts } from '../continuity.js';
import { siteCartFor, siteCartMessage } from '../siteCart.js';
import { stockAlertAction, stockEmailText, orderAction, orderAddressText, orderChangeButtons, frustrationOffer, FED_UP } from '../extras.js';
import { isAiPaused } from '../coexistence.js';
import { difyChat } from '../dify/client.js';
import { createSessionToken } from '../session.js';
import { withinLimit, bumpUsage, aiBudgetUsed } from '../tenants.js';
import { getConversation, saveConversation, upsertCustomer, updateCustomer } from './state.js';
import { addToCart, removeFromCart, subtotal, money, formatCart, setItemNote, MAX_QTY } from './cart.js';
import { starsLine, asksAboutReviews, reviewsReply } from '../socialProof.js';
import { placeOrder, refreshManualCart, ownsOrder, listOrders, ordersFor, sameOrderRef, paymentLabel, STATUS_TEXT, findOrderByReceipt, receiptUrl } from './orders.js';
import { quote, validatePromo, findPromo, upcomingSlots, matchZone, outwardCode, partialOutward } from './pricing.js';
import { orderingState, readyText, tipPercents, checkoutQuestions, preorderActive, preorderSlots, closedNowNote } from './ordering.js';
import { looksLikeOrder, splitOrder, matchLines } from './quickOrder.js';
import { findReward } from '../loyalty.js';
import { flowCheckoutOn, flowCheckoutMessage } from '../flowCheckout.js';
import { applyWho, loginHello, orderProof, tameName, chatLinkToken } from '../identity.js';
import { RETURN_INTENT, returnsOn, returnAction, returnText } from '../returns.js';
import { groupsFor, groupMessage, pickExtra, typedExtras, extrasTotal, extrasLabel } from './addons.js';
import { promoteAfterAnswer } from '../promote.js';
import { contactIn, WANTS_TO_PROCEED, THINKING, proceedButtons, thinkingButtons, boughtTogether, pairedAddOn } from '../closer.js';
import { captureLead } from '../leads.js';
import { readSourceTag } from '../printKit.js';
import { voucherSettings, referralValue, referralCode, findVoucher } from '../rewards.js';
import { VOUCHER_STATES, wantsVoucher, startVoucher, voucherAction, voucherText } from './giftVoucher.js';
import { createCheckoutSession } from '../payments/stripe.js';
import { payTrustLine } from './ordering.js';
import { dietAsked, suitable, dietLine, ALLERGY_NOTE } from '../diet.js';

const isWebChat = (ctx) => String(ctx.conv.waId).startsWith('web:');
import { findTriggeredFlow, startFlow, handleFlowButton, handleFlowAnswer, handleFlowForm, runFlow, getFlow, schedule } from './flows.js';
import { notify, fetchMedia, waLabel, waPhone } from '../whatsapp/cloudApi.js';
import { getDb, json } from '../db.js';
import { config as appConfig } from '../config.js';
import { alert } from '../ops.js';
import { emailShop } from '../email.js';
import { searchKnowledge, topicOf, topicDoc } from '../knowledge.js';
import { recordConsent, defaultWording } from '../consent.js';
import { pendingAction, pendingMessage, runPending, declinePending, isYes, isNo, handoverAsked } from '../ai/actions.js';
import { directConfigured, directTurn, suggestChoices, summarizeTopic, extractMemory } from '../ai/direct.js';
import { isUnsure, recordUnanswered } from '../insights.js';
import { voiceConfigured, transcribe } from '../ai/voice.js';
import { bookingsEnabled, takesBookings, bookingAction, bookingText, bookingFromText } from '../bookings.js';
import { saveRating, addRatingComment } from '../ratings.js';
import { teamStatus, hoursFromText, openStatus } from '../hours.js';
import { pushTeam } from '../push.js';
import { quizConfig } from '../quiz.js';
import { quotesOn, createQuote } from '../quotes.js';
import { ticketsOn, createTicket, ticketStatusText, getTicket } from '../tickets.js';
import { ownerCommand, isStaffNumber } from '../briefing.js';
import { parseTeach, teachAnswer, alertUnanswered } from '../teachBack.js';
import { visionConfigured, describeForSearch } from '../ai/vision.js';
import { difyAllowed } from '../ai/gate.js';
import { photoCardsOn, topPicks, photoCard, menuFileMessage, ASKS_FOR_MENU, catalogueFor, catalogueMessage, productCardsMessage } from '../showcase.js';

const consentWording = (ctx) => ctx.S.notifications?.consentWording || defaultWording(ctx.S.business.name);

// ---------- helpers ----------
const PAY_BUTTONS = { payment_link: '💳 Pay online', cod: '💵 Pay on delivery', bank_transfer: '🏦 Bank transfer' };
const FUL_BUTTONS = { delivery: '🚚 Delivery', pickup: '🏬 Collection' };

/** Convert common Markdown (from the LLM) to WhatsApp formatting. */
export function toWhatsAppFormatting(s) {
  return String(s || '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1: $2')
    .replace(/~~(.+?)~~/g, '~$1~')
    .trim();
}

const wasPrice = (p, sym) => (p.compareAtPrice ? ` (was ${money(p.compareAtPrice, sym)})` : '');
const norm = (s) => String(s || '').trim().toLowerCase().replace(/[!?.]+$/g, '');
// A chat handed to a person goes back to the assistant if no staff member replies within this time.
export const HANDOVER_TIMEOUT_MS = 15 * 60000;

function availablePaymentMethods(tenant, store) {
  if (store.type === 'shopify_public') return ['payment_link']; // paid on the shop's own Shopify checkout
  const S = tenant.settings.ordering;
  const all = (S.paymentMethods || ['cod']).filter(Boolean);
  const ok = all.filter((m) => m !== 'payment_link' || store.type !== 'manual' || S.paymentLinkUrl || tenant.settings.payments?.stripe?.secretKey);
  // the only method is a payment link with no link set up: the team sends one by hand (placeOrder says so) – never
  // a payment question with no buttons, which Meta rejects and which left nobody able to order (QA round 4)
  return ok.length ? ok : all.length ? all : ['cod'];
}

// ---------- screens ----------
const bookingsOnly = (ctx) => ctx.S.store?.type === 'none';
// ---------- website pop-up greeting (Settings → Website chat) ----------
export const DEFAULT_OPENER = "👋 Hello! What brings you here today? Anything in particular you're looking for?";
export const PAGE_OPENERS = [
  { match: '/(cart|basket|checkout)', text: 'Need a hand finishing your order? Ask me about delivery, payment or returns.' },
  { match: '/(products?|shop|item|collections)/', text: '👋 Questions about this? I can check details, stock and delivery for you.' },
  { match: '/(book|booking|pricing|prices|vouchers?|gift)', text: "👋 Hi! Want help choosing the right option? Tell me what you have in mind." },
];
/** The greeting for a page: the shop's own page rules first, then the built-in ones, then the shop's main greeting. */
export function openerFor(S, url) {
  const O = S.webchat?.opener || {};
  let path = '';
  try { path = new URL(url).pathname.toLowerCase(); } catch { path = String(url || '').toLowerCase(); }
  const rules = [...(Array.isArray(O.pages) ? O.pages : []), ...(O.pageRules === false ? [] : PAGE_OPENERS)];
  for (const r of rules) {
    if (!r?.match || !r?.text) continue;
    let hit = false;
    try { hit = r.custom === false || PAGE_OPENERS.includes(r) ? new RegExp(r.match, 'i').test(path) : path.includes(String(r.match).toLowerCase()); } catch { hit = false; }
    if (hit) return String(r.text).slice(0, 200);
  }
  return String(O.text || DEFAULT_OPENER).slice(0, 200);
}

// ---------- the shop's own welcome menu (Settings → Welcome menu) ----------
export const MENU_ACTIONS = ['answer', 'link', 'book', 'status', 'browse', 'ask', 'human', 'cart', 'callback', 'ticket', 'quiz', 'quote', 'voucher'];
export function menuOptions(S) {
  const W = S.welcomeMenu;
  if (!W?.enabled) return [];
  return (W.options || []).filter((o) => o && String(o.label || '').trim() && MENU_ACTIONS.includes(o.action)
    && (o.action !== 'answer' || String(o.value || '').trim()) && (o.action !== 'link' || /^https?:\/\/\S+$/i.test(String(o.value || '').trim()))).slice(0, 10);
}
function customMenu(ctx, intro) {
  const opts = menuOptions(ctx.S);
  if (!opts.length) return null;
  const ask = String(ctx.S.welcomeMenu.intro || '').trim() || 'How can we help?';
  const text = intro ? `${intro}\n\n${ask}` : ask;
  if (opts.length <= 3) return { type: 'buttons', text, buttons: opts.map((o, i) => ({ id: `wm:${i}`, title: shortLabel(o.label, 20) })) };
  return { type: 'list', text, button: String(ctx.S.welcomeMenu.button || 'Choose').slice(0, 20), sections: [{ title: 'Options', rows: opts.map((o, i) => ({ id: `wm:${i}`, title: shortLabel(o.label, 24), ...(o.description ? { description: String(o.description).slice(0, 72) } : {}) })) }] };
}
async function runMenuOption(ctx, i) {
  const o = menuOptions(ctx.S)[i];
  if (!o) return ctx.reply(mainMenu(ctx));
  const v = String(o.value || '').trim();
  switch (o.action) {
    case 'answer': return ctx.reply({ type: 'text', text: v });
    case 'voucher': return startVoucher(ctx) || handleText(ctx, 'gift vouchers');
    case 'link': {
      // a "Gift vouchers" link while vouchers are sold in the chat: sell it here instead of sending them away
      if (voucherSettings(ctx.S) && /gift|voucher/i.test(`${o.label} ${v}`) && startVoucher(ctx)) return;
      // answer in the chat first (from the shop's own pages), then the page, then "how can we help?"
      const label = String(o.label).replace(/^[^\p{L}\p{N}]+/u, '').trim();
      const summary = await topicSummary(ctx, o, { ai: (l, u) => summarizeTopic(ctx, l, u) }).catch(() => null);
      ctx.reply({ type: 'cta', text: summary || o.description || o.label, buttonText: String(o.buttonText || (summary ? 'Know more' : 'Open')).slice(0, 20), url: v });
      if (leadSettings(ctx.S).enabled && o.leadOffer !== false) return ctx.reply(leadOffer(ctx, label, `Would you like our team to help you with this?`));
      return;
    }
    case 'ask': return v ? handleText(ctx, v) : handleAction(ctx, 'ask');
    case 'callback': return leadAction(ctx, `call:${String(o.label).replace(/^[^\p{L}\p{N}]+/u, '').trim().slice(0, 60)}`); // "Get a quote" → the call-back request
    default: return handleAction(ctx, o.action); // book, status, browse, human, cart
  }
}

function mainMenu(ctx, intro) {
  const own = customMenu(ctx, intro);
  if (own) return own;
  if (bookingsOnly(ctx)) {
    return {
      type: 'buttons',
      text: intro || `${starsLine(ctx.S) ? `${starsLine(ctx.S)}\n\n` : ''}What would you like to do? You can also just type your question (e.g. "${ctx.S.business.exampleQuery || 'how much is a test day?'}").`,
      buttons: [{ id: 'book', title: String(ctx.S.business.bookingButton || (bookingsEnabled(ctx.S) ? '📅 Book now' : '📅 How to book')).slice(0, 20) }, { id: 'ask', title: '❓ Ask a question' }, { id: 'human', title: '🙋 Talk to a person' }],
    };
  }
  const n = ctx.conv.cart.reduce((s, i) => s + i.quantity, 0);
  return {
    type: 'buttons',
    text: intro || `${starsLine(ctx.S) ? `${starsLine(ctx.S)}\n\n` : ''}What would you like to do? You can also just type what you're looking for (e.g. "${ctx.S.business.exampleQuery || (foodShop(ctx.S) ? 'something veggie' : null) || 'gift ideas under £20'}").`,
    buttons: [
      { id: 'browse', title: '🛍️ Browse' },
      { id: 'cart', title: n ? `🛒 Cart (${n})` : '🛒 Cart' },
      { id: 'more', title: '☰ More' },
    ],
  };
}

function moreMenu() {
  return {
    type: 'list',
    text: 'How can we help?',
    button: 'Options',
    sections: [
      {
        title: 'Help',
        rows: [
          { id: 'status', title: '📦 Order status', description: 'Track a recent order' },
          { id: 'human', title: '🙋 Talk to a person', description: 'Chat with our team' },
          { id: 'subscribe', title: '🔔 Get offers', description: 'Receive deals on WhatsApp' },
          { id: 'unsubscribe', title: '🔕 Stop offers', description: 'Opt out of promotions' },
        ],
      },
    ],
  };
}

function productList(ctx, products, text) {
  // WhatsApp with a Meta catalogue: product cards with photos (only items Meta has; otherwise the normal list)
  if (catalogueFor(ctx)) {
    const cards = productCardsMessage(ctx.S, products, text);
    if (cards) return cards;
  }
  const sym = ctx.S.business.currencySymbol || '£';
  return {
    type: 'list',
    text,
    button: 'View products',
    sections: [
      {
        title: 'Products',
        rows: products.slice(0, 10).map((p) => ({
          id: `p:${p.id}`,
          title: p.title,
          description: `${money(p.price, sym)}${wasPrice(p, sym)}${p.available ? '' : ' · out of stock'}${p.description ? ' · ' + p.description : ''}`,
        })),
      },
    ],
  };
}

/**
 * Browse: the shop's WhatsApp catalogue when it has one; otherwise the menu picture / PDF (if uploaded), the top
 * picks as photo cards, then the categories. Each picture step only happens when the shop has it.
 */
async function browse(ctx) {
  if (catalogueFor(ctx)) {
    ctx.reply(catalogueMessage(ctx.S));
    return ctx.reply({ type: 'buttons', text: 'Prefer to choose here? Pick a category, or type what you’re after.', buttons: [{ id: 'cats', title: '📂 Categories' }, { id: 'cart', title: '🛒 Cart' }, { id: 'human', title: '🙋 Ask us' }] });
  }
  return showCategories(ctx, { pictures: true });
}

async function showCategories(ctx, { pictures = false } = {}) {
  if (pictures && !(Date.now() - (ctx.conv.data.picsShown || 0) < 12 * 3600e3)) {
    const menu = menuFileMessage(ctx.S);
    if (menu) ctx.reply(menu);
    if (photoCardsOn(ctx.S)) {
      const top = await topPicks(ctx.store, ctx.S, 3).catch(() => []);
      if (top.length) {
        ctx.reply({ type: 'text', text: '⭐ *Our favourites*' });
        for (const p of top) ctx.reply(photoCard(p, ctx.S, { basket: !!siteCartFor(ctx) }));
      }
    }
    if (menu || photoCardsOn(ctx.S)) ctx.conv.data.picsShown = Date.now(); // once per chat; "see menu" shows the picture again
  }
  const cats = await ctx.store.listCategories();
  if (!cats.length) {
    // nothing to sell in this chat at all (a sales or info assistant): say so, never an empty search for "" (Grok round 9)
    const any = await ctx.store.searchProducts('', { limit: 1 }).catch(() => []);
    if (!any.length) return ctx.reply({ type: 'buttons', text: "There's nothing to order in this chat – but ask me anything and I'll help, or talk to the team.", buttons: [{ id: 'human', title: '🙋 Talk to a person' }] });
    return showSearchResults(ctx, '', 'Here are our products:');
  }
  if (cats.length === 1) return showCategory(ctx, cats[0].id, cats[0].title);
  ctx.reply({
    type: 'list',
    text: 'Choose a category 👇',
    button: 'Categories',
    sections: [{ title: 'Categories', rows: cats.slice(0, 10).map((c) => ({ id: `cat:${c.id}`, title: c.title })) }],
    footer: 'Or type what you are looking for',
  });
}

/**
 * One category, 9 products a page plus "➡️ More" – a WhatsApp list holds 10 rows, so the 11th pizza on a menu could
 * never be tapped (WhatsApp QA, Dec 2026).
 */
async function showCategory(ctx, id, title, page = 0) {
  const PER = 9;
  const all = await ctx.store.productsInCategory(id, { limit: Math.min(62, (page + 1) * PER + 2) });
  const start = page * PER;
  // exactly 10 left: all ten fit; more than that: nine and a "More" row
  const products = all.length - start === PER + 1 ? all.slice(start) : all.slice(start, start + PER);
  if (!products.length) return ctx.reply(mainMenu(ctx, page ? 'That’s everything in this category.' : 'That category is empty right now.'));
  const more = all.length > start + products.length;
  const head = [title ? `*${title}*` : '', page ? `(page ${page + 1})` : ''].filter(Boolean).join(' ');
  const msg = productList(ctx, products, head ? `${head} — tap a product to see details.` : 'Tap a product to see details.');
  if (more && msg.type === 'list') msg.sections[0].rows.push({ id: `catm:${page + 1}|${id}`, title: '➡️ More', description: 'See the next items' });
  ctx.reply(msg);
}

async function showSearchResults(ctx, query, text) {
  // emoji only / invisible characters ("👍", "🍕🍕"): no words to search, so not the whole catalogue (QA round 2)
  if (query && !/[\p{L}\p{N}]/u.test(query)) {
    ctx.reply(mainMenu(ctx, /👍|👌|🙏|❤️|😊|🙂/u.test(query) ? '😊 Anything else I can help with?' : 'What can I help you with?'));
    return [];
  }
  const products = await ctx.store.searchProducts(query, { limit: 10 });
  // a long message is never quoted back whole (QA round 2: a 4000-character message made a 4087-character reply)
  const shown = String(query || '').length > 60 ? `${String(query).slice(0, 57).trim()}…` : query;
  if (!products.length) {
    ctx.reply(mainMenu(ctx, `Sorry, I couldn't find anything for “${shown}”. Try another word or browse our categories.`));
    return [];
  }
  ctx.reply(productList(ctx, products, text || `Here's what I found for “${shown}”:`));
  return products;
}

async function showProduct(ctx, productId) {
  const p = await ctx.store.getProduct(productId);
  if (!p) return ctx.reply(mainMenu(ctx, 'Sorry, that product is no longer available.'));
  const sym = ctx.S.business.currencySymbol || '£';
  const price = p.compareAtPrice ? `~${money(p.compareAtPrice, sym)}~ *${money(p.price, sym)}* 🔥` : money(p.price, sym);
  const diet = dietLine(p);
  const caption = `*${p.title}*\n${price}${p.available ? '' : ' — currently out of stock'}\n\n${p.description || ''}${diet ? `\n\n${diet}\n_${ALLERGY_NOTE}_` : ''}`.trim();
  if (p.image) ctx.reply({ type: 'image', url: p.image, caption });
  const variants = p.variants.filter((v) => v.available);
  if (!p.available || !variants.length) {
    return ctx.reply({ type: 'buttons', text: p.image ? 'This item is out of stock.' : caption, buttons: [{ id: `notifyme:${p.id}`, title: '🔔 Notify me' }, { id: 'browse', title: '🛍️ Browse' }, { id: 'human', title: '🙋 Ask us' }] });
  }
  if (variants.length > 1) {
    return ctx.reply({
      type: 'list',
      text: p.image ? 'Choose an option:' : `${caption}\n\nChoose an option:`,
      button: 'Options',
      sections: [{ title: 'Options', rows: variants.slice(0, 10).map((v) => ({ id: `v:${p.id}|${v.id}`, title: v.title, description: money(v.price, sym) })) }],
    });
  }
  ctx.reply({
    type: 'buttons',
    text: p.image ? `Would you like to add this to your ${siteCartFor(ctx) ? 'basket' : 'cart'}?` : caption,
    buttons: siteCartFor(ctx)
      ? [{ id: `v:${p.id}|${variants[0].id}`, title: '➕ Add to basket' }, ...(p.url ? [] : [{ id: 'browse', title: '🛍️ Browse' }])]
      : [{ id: `v:${p.id}|${variants[0].id}`, title: '➕ Add to cart' }, { id: 'browse', title: '🛍️ Browse' }, { id: 'cart', title: '🛒 View cart' }],
  });
}

async function chooseVariant(ctx, productId, variantId) {
  const p = await ctx.store.getProduct(productId);
  const v = p?.variants.find((x) => String(x.id) === String(variantId));
  if (!p || !v || !v.available) return ctx.reply(mainMenu(ctx, 'Sorry, that option is no longer available.'));
  ctx.conv.state = 'awaiting_qty';
  ctx.conv.data.pending = { productId: p.id, variantId: v.id, title: v.title === p.title ? p.title : `${p.title} (${v.title})`, price: v.price, stock: v.stock ?? null };
  // paid extras ("Extra cheese +£1", "Choose 2 sides") before the quantity – not for the shop's own website basket
  const groups = siteCartFor(ctx) ? [] : groupsFor(ctx.S, p);
  if (groups.length) {
    Object.assign(ctx.conv.data.pending, { groups, gi: 0, extras: [] });
    ctx.conv.state = 'choosing_extras';
    return ctx.reply(groupMessage(groups[0], 0, [], { sym: ctx.S.business.currencySymbol || '£', title: ctx.conv.data.pending.title }));
  }
  return askQty(ctx);
}

/** Paid extras: a tap ("x:0:2" / "x:done") or a typed answer while choosing. */
function extrasStep(ctx, arg, typed) {
  const pd = ctx.conv.data.pending;
  if (!pd?.groups) return ctx.reply(mainMenu(ctx));
  const sym = ctx.S.business.currencySymbol || '£';
  const g = pd.groups[pd.gi];
  let next = false;
  if (typed !== undefined) {
    const got = typedExtras(g, typed);
    if (!got) return ctx.reply({ ...groupMessage(g, pd.gi, pd.extras, { sym, title: pd.title }), text: `Sorry, I didn't catch that – tap an option below 👇\n\n${groupMessage(g, pd.gi, pd.extras, { sym, title: pd.title }).text}` });
    if (got === 'done') next = true;
    else for (const oi of got) next = pickExtra(pd.groups, pd.extras, pd.gi, oi).done || next;
  } else if (arg === 'done') next = true;
  else {
    const [gi, oi] = String(arg).split(':').map(Number);
    if (gi !== pd.gi) return ctx.reply(groupMessage(g, pd.gi, pd.extras, { sym, title: pd.title }));
    next = pickExtra(pd.groups, pd.extras, gi, oi).done;
  }
  const chosen = pd.extras.filter((e) => e.group === g.name).length;
  if (next && chosen < g.min) return ctx.reply(groupMessage(g, pd.gi, pd.extras, { sym, title: pd.title }));
  if (!next) return ctx.reply(groupMessage(g, pd.gi, pd.extras, { sym, title: pd.title }));
  pd.gi += 1;
  if (pd.gi < pd.groups.length) return ctx.reply(groupMessage(pd.groups[pd.gi], pd.gi, pd.extras, { sym, title: pd.title }));
  // all groups done: the extras go into the line's title and unit price
  const extras = pd.extras;
  delete pd.groups; delete pd.gi;
  if (extras.length) {
    pd.price = Math.round((Number(pd.price) + extrasTotal(extras)) * 100) / 100;
    pd.title = `${pd.title} + ${extrasLabel(extras)}`.slice(0, 200);
  } else delete pd.extras;
  ctx.conv.state = 'awaiting_qty';
  return askQty(ctx);
}

async function askQty(ctx) {
  const p = { id: ctx.conv.data.pending.productId };
  // from a one-message order: the quantity was already said
  const qq = ctx.conv.data.quickQty;
  if (qq && String(qq.productId) === String(p.id)) {
    delete ctx.conv.data.quickQty;
    await addPending(ctx, qq.quantity);
    // more items from that message still need their extras chosen ("2 pepperoni and a margherita")
    const next = (ctx.conv.data.extrasQueue || []).shift();
    if (!ctx.conv.data.extrasQueue?.length) delete ctx.conv.data.extrasQueue;
    if (next) { ctx.conv.data.quickQty = { productId: next.productId, quantity: next.quantity }; return chooseVariant(ctx, next.productId, next.variantId); }
    return;
  }
  ctx.reply(qtyList(ctx));
}
/** "How many?" – each row carries the item, so a tap on an older list can't add a different item (WhatsApp QA, Dec 2026). */
function qtyList(ctx, intro = '') {
  const pd = ctx.conv.data.pending;
  return {
    type: 'list',
    text: `${intro}How many *${pd.title}* would you like? (or type a number)`,
    button: 'Quantity',
    sections: [{ title: 'Quantity', rows: [1, 2, 3, 4, 5, 6, 8, 10].map((n) => ({ id: `q:${n}|${pd.productId}|${pd.variantId}`, title: String(n) })) }],
  };
}
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, 'a dozen': 12 };
/** A quantity typed at "how many?": "3", "3x", "2 please", "ten", "a dozen" → the number; anything else → null. */
export function typedQty(t) {
  // "make it 3", "I'll have 3", "3 please", "can I get 2" (Grok round 9: "make it 3" at "How many?" went to the AI)
  const m = String(t || '').toLowerCase().trim().replace(/^(?:make (?:it|that)|i'?ll (?:have|take)|i want|i'?d like|can i (?:have|get)|let'?s (?:do|go with)|go with)\s+/, '').match(/^(?:just |only )?(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a dozen|dozen)\s*(?:x|×|of them|please|pls|thanks|thank you)?[.!]?$/);
  if (!m) return null;
  return NUM_WORDS[m[1]] ?? Number(m[1]);
}
/** A quantity is a whole number from 1 to 99 – 0, 500 or -5 get a clear answer instead of "Added 0 ×" (1 added). */
function addQty(ctx, n) {
  if (!ctx.conv.data.pending) return ctx.reply(mainMenu(ctx));
  if (!Number.isInteger(n) || n < 1) return ctx.reply(qtyList(ctx, 'Please choose at least 1. '));
  if (n > 99) return ctx.reply(qtyList(ctx, `The most I can add at once is 99 – for a bigger order, please talk to our team. `));
  return addPending(ctx, n);
}

async function addPending(ctx, qty) {
  const pending = ctx.conv.data.pending;
  if (!pending) return ctx.reply(mainMenu(ctx));
  if (pending.stock !== null && pending.stock !== undefined && pending.stock !== '') {
    const inCart = ctx.conv.cart.filter((i) => i.productId === pending.productId && i.variantId === pending.variantId).reduce((n, i) => n + i.quantity, 0);
    if (qty + inCart > Number(pending.stock)) return ctx.reply({ type: 'text', text: `Sorry, we only have ${Math.max(0, Number(pending.stock) - inCart)} more of ${pending.title} in stock. Please pick a smaller quantity.` });
  }
  const { stock: _stock, ...item } = pending;
  // on the shop's own Shopify / WooCommerce site: straight into the site's real basket
  const site = siteCartFor(ctx);
  const msg = site && siteCartMessage(ctx, site, item, qty);
  if (msg) {
    delete ctx.conv.data.pending;
    ctx.conv.state = 'idle';
    ctx.conv.data.siteCartAdds = (ctx.conv.data.siteCartAdds || 0) + 1;
    return ctx.reply(msg);
  }
  addToCart(ctx.conv.cart, { ...item, quantity: qty });
  delete ctx.conv.data.pending;
  ctx.conv.data.reminded = false;
  ctx.conv.state = 'idle';
  const sym = ctx.S.business.currencySymbol || '£';
  // one add-on: the owner's own "goes well with" pick first, else what this shop's customers really buy together
  // (no suggestion when there's neither)
  const addOnsOn = ctx.S.ordering?.addOns !== false;
  const owned = addOnsOn ? await pairedAddOn(ctx.S, ctx.store, ctx.conv.cart).catch(() => null) : null;
  const addOnId = owned || !addOnsOn ? null : boughtTogether(getDb(), ctx.tenant.id, ctx.conv.cart.map((i) => i.productId));
  const addOn = owned || (addOnId ? await ctx.store.getProduct(addOnId).catch(() => null) : null);
  const offer = addOn && addOn.available !== false ? addOn : null;
  // "no onions?" – told once per chat, the first time something goes in the basket
  const noteHint = itemNotesOn(ctx.S) && !ctx.conv.data.noteHint ? (foodShop(ctx.S) ? '\n_📝 Any changes, like *no onions*? Just type *note* and your request._' : '\n_📝 A request for this item? Just type *note* and your request._') : '';
  if (noteHint) ctx.conv.data.noteHint = true;
  ctx.reply({
    type: 'buttons',
    text: `Added ${qty} × ${pending.title} to your cart ✅\nCart subtotal: *${money(subtotal(ctx.conv.cart), sym)}*${noteHint}${offer ? `\n\n💡 Customers often add *${offer.title}* (${money(offer.price, sym)}).` : ''}`,
    buttons: [{ id: 'checkout', title: '✅ Checkout' }, offer ? { id: `p:${offer.id}`, title: shortLabel(`➕ ${offer.title}`) } : { id: 'browse', title: '🛍️ Keep shopping' }, { id: 'cart', title: '🛒 View cart' }],
  });
}

/** Food businesses get food examples ("no onions"); an RC shop or a florist gets a plain one (the Grok run, Dec 2026). */
export const foodShop = (S) => ['takeaway', 'hospitality'].includes(S.trade) || !!S.kitchen?.enabled || (S.store?.manual?.products || []).some((p) => Array.isArray(p.allergens) || (p.dietary || []).length);

/** Requests on single items ("no onions"). On unless the owner switches it off (ordering.itemNotes = false). */
export const itemNotesOn = (S) => S.ordering?.itemNotes !== false;

/** "note no onions" (the last item added), "note 2 well done", "note 2 none" (clears it). → a reply, or false. */
function itemNote(ctx, text) {
  if (!ctx.conv.cart.length || !itemNotesOn(ctx.S)) return false;
  const m = String(text).trim().match(/^(?:add (?:a )?)?notes?(?:\s+(?:for|on|to)(?:\s+item)?)?\s*#?(\d{1,2})?\s*[:\-–]?\s*([\s\S]*)$/i);
  // at the order summary, "note: leave it in the porch" is for the whole order unless an item number is given
  if (!m || (ctx.conv.state === 'checkout_confirm' && !m[1])) return false;
  const sym = ctx.S.business.currencySymbol || '£';
  const n = m[1] ? Number(m[1]) : ctx.conv.cart.length;
  if (!m[2].trim()) return ctx.reply({ type: 'text', text: `📝 What would you like? For example: *note ${ctx.conv.cart.length > 1 ? `${n} ` : ''}no onions*` });
  const line = setItemNote(ctx.conv.cart, n - 1, m[2]);
  if (!line) return ctx.reply({ type: 'text', text: `There's no item ${n} in your cart. Type *cart* to see the numbers.` });
  if (ctx.conv.state === 'checkout_confirm') return showSummary(ctx, line.note ? `📝 Noted for ${line.baseTitle}.` : '📝 Note removed.');
  return ctx.reply({ type: 'buttons', text: `${line.note ? `📝 Got it – *${line.baseTitle}*: ${line.note}` : `📝 Note removed from *${line.title}*.`}\n\n${formatCart(ctx.conv.cart, sym)}`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }, { id: 'cart', title: '🛒 View cart' }] });
}

// ---------- basket changes in plain words ----------
// "remove the coke", "make the pepperoni just 1", "change item 2 to 3", "only 1 burger": these change the real basket
// before the AI sees the message. Without this the AI (which can't touch the basket) said "done" while checkout still
// had the old items – the Grok run, Dec 2026.
const NUMWORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, none: 0, zero: 0, a: 1, an: 1 };
const qtyOf = (s) => (/^\d{1,2}$/.test(s) ? Number(s) : NUMWORD[s] ?? null);
const NUM = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|zero|none)';
const sing = (w) => w.replace(/(ies)$/, 'y').replace(/(ches|shes|sses|xes)$/, (m) => m.slice(0, -2)).replace(/([^s])s$/, '$1');
const CART_WORDS = new Set(['the', 'my', 'that', 'this', 'those', 'these', 'all', 'of', 'item', 'items', 'please', 'from', 'cart', 'basket', 'order', 'bag', 'one', 'ones', 'x', 'and', 'just', 'only', 'pls', 'thanks']);

/** The basket line the customer means ("the coke", "item 2", "the Rhino arms") → its index, or -1 if unsure. */
export function cartLineFor(cart, what) {
  const w = String(what || '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim();
  const num = w.match(/^(?:item\s*|number\s*|no\.?\s*|#)?(\d{1,2})$/);
  if (num) return Number(num[1]) - 1 < cart.length ? Number(num[1]) - 1 : -1;
  const raw = w.split(' ').filter((x) => x.length > 1 && !CART_WORDS.has(x));
  if (!raw.length) return cart.length === 1 && /^(it|that|this|that one|this one)$/.test(w) ? 0 : -1;
  // each typed word as written, singular, and without a plain "s" ("brownies" → "brownie", not only "browny")
  const forms = raw.map((x) => [...new Set([x, sing(x), x.replace(/s$/, '')])]);
  const scores = cart.map((line) => {
    const title = String(line.baseTitle || line.title).toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ');
    const tw = title.split(/\s+/).filter(Boolean);
    const tws = new Set([...tw, ...tw.map(sing)]);
    // a whole word, or the start of one ("pep" no, "pepp" → "pepperoni") – never the middle of a word
    // (WhatsApp QA round 3: "remove the cola" removed the Chocolate Brownie)
    return forms.filter((fs) => fs.some((x) => tws.has(x) || (x.length >= 4 && tw.some((t) => t.startsWith(x))))).length;
  });
  const best = Math.max(...scores);
  if (best < 1 || scores.filter((s) => s === best).length > 1) return -1;
  return scores.indexOf(best);
}

/** A plain-words basket change → { index, qty } (qty 0 = remove), or null when it isn't one or the item isn't in the basket. */
export function cartEditIn(cart, text) {
  if (!cart?.length) return null;
  const t = String(text || '').toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ').trim().replace(/^(?:please|pls|can you|could you|can u|ok|okay|actually|sorry)\s+/, '').replace(/\s+(?:please|pls|thanks|thank you)$/, '');
  if (t.length > 80) return null;
  let m;
  const line = (what) => cartLineFor(cart, what);
  // "remove the coke", "take the chips off", "delete 1 pepperoni from my basket", "get rid of item 2"
  if ((m = t.match(/^(?:remove|delete|take off|take out|drop|get rid of|scrap|cancel|lose)\s+(?:the\s+|my\s+|that\s+|all\s+(?:the\s+)?)?(.+?)(?:\s+(?:off|out|from|out of)(?:\s+(?:my|the))?(?:\s+(?:cart|basket|order|bag))?)?$/))
    || (m = t.match(/^take\s+(?:the\s+|my\s+)?(.+?)\s+(?:off|out)(?:\s+(?:of\s+)?(?:my|the)?\s*(?:cart|basket|order|bag))?$/))
    || (m = t.match(/^(?:no more|no)\s+(.+?)\s+(?:please|any ?more|after all)$/))) {
    const what = m[1].replace(/\s+(?:off|out)$/, '');
    const n = what.match(new RegExp(`^${NUM}\\s+(.+)$`));
    const i = line(n ? n[2] : what);
    if (i < 0) return null;
    return { index: i, qty: n && qtyOf(n[1]) ? Math.max(0, cart[i].quantity - qtyOf(n[1])) : 0 };
  }
  // "make the pepperoni just 1", "change item 2 to 3", "set the coke quantity to 2", "pepperoni to 1"
  if ((m = t.match(new RegExp(`^(?:make|change|set|update|put|reduce|increase|lower)?\\s*(?:the\\s+|my\\s+)?(.+?)\\s+(?:quantity\\s+|qty\\s+|amount\\s+)?(?:to|into|down to|up to)?\\s*(?:just|only)?\\s*${NUM}(?:\\s+(?:of them|please|instead|only))?$`)))) {
    const q = qtyOf(m[2]);
    // "pizza for 2", "table for 4", "I want 2" aren't changes to what's already in the basket
    if (q == null || /^(i|i'?ll|i want|i'?d like|add|get|give me|can i (?:have|get)|order|table|book)\b/.test(m[1]) || /\b(for|at|on|in|by|under|over|than|is|are)$/.test(m[1])) return null;
    const i = line(m[1].replace(/\s+(?:quantity|qty|amount)$/, ''));
    return i < 0 ? null : { index: i, qty: q };
  }
  // "only 1 pepperoni", "just one coke"
  if ((m = t.match(new RegExp(`^(?:just|only)\\s+${NUM}\\s+(.+?)(?:\\s+instead)?$`)))) {
    const q = qtyOf(m[1]);
    const i = line(m[2]);
    return i < 0 || q == null ? null : { index: i, qty: q };
  }
  return null;
}

/**
 * "drop the olives" / "add mushrooms too": a change to an extra on a basket line, not to the line itself. Grok round 11:
 * "drop the olives" deleted the whole "Margherita + … Olives" pizza, and "add mushrooms too" went past the 3-topping limit
 * without a word. Returns false when the message isn't about an extra.
 */
function extraEdit(ctx, text) {
  const cart = ctx.conv.cart;
  if (!cart?.length) return false;
  const t = String(text || '').toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ').trim().replace(/^(?:please|pls|ok|okay|actually|and|oh and|also)\s+/, '');
  if (t.length > 60) return false;
  const plain = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const same = (a, b) => { const x = plain(a), y = plain(b); return x && y && (x === y || x.replace(/s$/, '') === y.replace(/s$/, '') || (y.length >= 4 && x.includes(y))); };
  const sym = ctx.S.business.currencySymbol || '£';
  const rebuild = (line) => {
    const head = String(line.baseTitle || line.title).replace(/ \+ .*$/, '');
    const base = `${head}${line.extras?.length ? ` + ${extrasLabel(line.extras)}` : ''}`.slice(0, 200);
    if (line.note) { line.baseTitle = base; line.title = `${base} (📝 ${line.note})`; } else { line.title = base; delete line.baseTitle; }
    if (!line.extras?.length) delete line.extras;
  };
  const after = (done) => {
    if (ctx.conv.state === 'checkout_confirm') return showSummary(ctx, done) || true;
    return ctx.reply({ type: 'buttons', text: `${done}\n\n🛒 *Your cart*\n\n${formatCart(cart, sym)}`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }] }) || true;
  };
  let m;
  if ((m = t.match(/^(?:remove|delete|drop|take off|take out|get rid of|lose|scrap|no|without|hold)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:off|please|after all|from (?:it|that|the [a-z ]+|my [a-z ]+)))*$/))) {
    const what = m[1];
    const hits = cart.map((l, i) => ({ l, i, e: (l.extras || []).find((x) => same(x.name, what)) })).filter((h) => h.e);
    // it must be the extra they mean, not a product that happens to share the word ("remove the cheese pizza")
    if (!hits.length || cart.some((l) => same(String(l.baseTitle || l.title).replace(/ \+ .*$/, ''), what))) return false;
    const h = hits[hits.length - 1];
    h.l.extras = h.l.extras.filter((x) => x !== h.e);
    h.l.price = Math.round((Number(h.l.price) - Number(h.e.price || 0)) * 100) / 100;
    rebuild(h.l);
    saveConversation(ctx.conv);
    return after(`🗑️ Took *${h.e.name}* off – the rest of the item stays.`);
  }
  if ((m = t.match(/^(?:add|with|plus|put|i'?d like|can i (?:have|get)|also|make (?:it|that|mine)(?: a| with)?|change (?:it |that )?to|switch (?:it |that )?to|go for)\s+(?:some\s+|on\s+)?(.+?)(?:\s+(?:too|as well|also|please|on (?:it|that|top|the [a-z ]+)))*$/))) {
    const what = m[1].replace(/^(?:extra|more)\s+(?=\S)/, (x) => (/^extra\s+cheese/.test(m[1]) ? x : ''));
    // "add garlic bread" where garlic bread is also on the menu by itself: that's a new item, not an extra
    if ((ctx.S.store?.manual?.products || []).some((p) => same(p.title, what) || same(what, p.title))) return false;
    for (let i = cart.length - 1; i >= 0; i--) {
      const line = cart[i];
      const groups = groupsFor(ctx.S, { id: line.productId });
      for (const g of groups) {
        const o = g.options.find((x) => same(x.name, what) || same(x.name, m[1]));
        if (!o) continue;
        const have = (line.extras || []).filter((x) => x.group === g.name);
        if (have.some((x) => x.name === o.name)) return after(`*${o.name}* is already on it.`);
        if (have.length >= g.max) {
          if (g.max === 1) { // a choice of one (crust, size…): swap it
            line.price = Math.round((Number(line.price) - Number(have[0].price || 0) + Number(o.price || 0)) * 100) / 100;
            line.extras = [...(line.extras || []).filter((x) => x !== have[0]), { group: g.name, name: o.name, price: Number(o.price) || 0 }];
            rebuild(line); saveConversation(ctx.conv);
            return after(`🔄 Swapped *${have[0].name}* for *${o.name}*.`);
          }
          return ctx.reply({ type: 'text', text: `A ${String(line.baseTitle || line.title).replace(/ \+ .*$/, '')} can have up to ${g.max} ${g.name.toLowerCase()} – it already has ${have.map((x) => x.name).join(', ')}. Which one should I swap for ${o.name}? (e.g. "drop the ${have[have.length - 1].name.toLowerCase()}", then "add ${o.name.toLowerCase()}")` }) || true;
        }
        line.extras = [...(line.extras || []), { group: g.name, name: o.name, price: Number(o.price) || 0 }];
        line.price = Math.round((Number(line.price) + Number(o.price || 0)) * 100) / 100;
        rebuild(line); saveConversation(ctx.conv);
        return after(`➕ Added *${o.name}*${Number(o.price) ? ` (+${money(Number(o.price), sym)})` : ''}.`);
      }
    }
  }
  return false;
}

/**
 * Whole-basket commands that used to be answered in words only (Grok round 12): "empty my basket" / "remove
 * everything" / "start again" clear it; "make both pizzas large" changes the size on the lines that have one;
 * "swap the pepperoni for a margherita" takes one off and starts the other. Returns false when it isn't one.
 */
async function basketCommand(ctx, text) {
  const cart = ctx.conv.cart;
  if (!cart?.length || String(ctx.conv.state || '').startsWith('checkout_')) return false;
  const t = String(text || '').toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ').trim().replace(/^(?:please|pls|ok|okay|actually|can you|could you)\s+/, '').replace(/\s+(?:please|pls|thanks)$/, '');
  const sym = ctx.S.business.currencySymbol || '£';
  if (/^(?:remove|delete|clear|empty|bin|scrap)\s+(?:everything|it all|all|all of it|(?:my |the )?(?:whole )?(?:basket|cart|order))$|^(?:empty|clear)\s+(?:my |the )?(?:basket|cart)$|^start (?:again|over|afresh)$|^(?:start )?(?:a )?new order$/.test(t)) {
    cart.length = 0;
    saveConversation(ctx.conv);
    return ctx.reply(mainMenu(ctx, '🗑️ Basket cleared – starting fresh. What would you like?')) || true;
  }
  let m = t.match(/^(?:make|change|switch|turn)\s+(it|that|them|both|all|everything|all of them|both of them|the [a-z' ]{2,40}?)(?:\s+(?:pizzas?|ones|items|of them))?\s+(?:to\s+|into\s+)?(?:an?\s+)?([a-z]+)(?:\s+(?:ones?|size|sized|instead|pizzas?))*$/);
  if (m) {
    const size = m[2];
    const lines = [];
    for (let i = 0; i < cart.length; i++) {
      const p = await ctx.store.getProduct(cart[i].productId).catch(() => null);
      const v = (p?.variants || []).find((x) => String(x.title).toLowerCase() === size || String(x.title).toLowerCase().startsWith(size));
      if (p && v && (p.variants || []).length > 1) lines.push({ i, p, v });
    }
    if (!lines.length) return false;
    const which = /^(it|that)$/.test(m[1]) ? [lines[lines.length - 1]] : /^the /.test(m[1]) ? lines.filter((x) => cartLineFor([cart[x.i]], m[1].replace(/^the /, '').replace(/\s+(?:ones?|pizzas?)$/, '')) === 0 || /pizzas?|ones?|items?|both|all/.test(m[1])) : lines;
    if (!which.length) return false;
    const changed = [];
    for (const { i, p, v } of which) {
      const line = cart[i];
      if (!v.available) continue;
      const head = `${p.title} (${v.title})`;
      line.variantId = v.id;
      line.price = Math.round((Number(v.price) + extrasTotal(line.extras || [])) * 100) / 100;
      const base = `${head}${line.extras?.length ? ` + ${extrasLabel(line.extras)}` : ''}`.slice(0, 200);
      if (line.note) { line.baseTitle = base; line.title = `${base} (📝 ${line.note})`; } else line.title = base;
      changed.push(head);
    }
    if (!changed.length) return ctx.reply({ type: 'text', text: `Sorry – ${size} isn't available right now.` }) || true;
    saveConversation(ctx.conv);
    return ctx.reply({ type: 'buttons', text: `✏️ Changed to ${size}: ${changed.join(', ')}.\n\n🛒 *Your cart*\n\n${formatCart(cart, sym)}`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }] }) || true;
  }
  m = t.match(/^(?:swap|replace|change|switch|exchange)\s+(?:the\s+|my\s+)?(.+?)\s+(?:for|with|to)\s+(?:an?\s+|the\s+|one\s+)?(.+)$/);
  if (m) {
    const i = cartLineFor(cart, m[1]);
    if (i < 0) return false;
    const split = await splitOrder(ctx.tenant.id, m[2]).catch(() => ({ items: [] }));
    const found = split.items.length ? await matchLines(ctx.store, split.items).catch(() => null) : null;
    if (!found || (!found.matched.length && !found.needsOption.length)) return false;
    const [gone] = cart.splice(i, 1);
    saveConversation(ctx.conv);
    ctx.reply({ type: 'text', text: `🔄 Took off *${gone.baseTitle || gone.title}* – now adding the ${m[2]}.` });
    const r = await quickOrder(ctx, `${gone.quantity > 1 ? gone.quantity + ' ' : ''}${m[2]}`);
    if (r === false) { cart.splice(i, 0, gone); saveConversation(ctx.conv); return ctx.reply({ type: 'text', text: `Sorry, I couldn't find the ${m[2]} – I've put the ${gone.baseTitle || gone.title} back.` }) || true; }
    return true;
  }
  return false;
}

function cartEdit(ctx, text) {
  const x = extraEdit(ctx, text);
  if (x !== false) return x;
  const e = cartEditIn(ctx.conv.cart, text);
  if (!e) return false;
  const sym = ctx.S.business.currencySymbol || '£';
  const line = ctx.conv.cart[e.index];
  const name = line.baseTitle || line.title;
  if (e.qty <= 0) removeFromCart(ctx.conv.cart, e.index);
  else line.quantity = Math.min(MAX_QTY, e.qty);
  const done = e.qty <= 0 ? `🗑️ Removed *${name}*.` : `✏️ *${name}* × ${line.quantity} now.`;
  if (ctx.conv.state === 'checkout_confirm' && ctx.conv.cart.length) return showSummary(ctx, done) || true;
  if (!ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, `${done} Your cart is empty now.`)) || true;
  return ctx.reply({ type: 'buttons', text: `${done}\n\n🛒 *Your cart*\n\n${formatCart(ctx.conv.cart, sym)}`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }, { id: 'cart', title: '🛒 View cart' }] }) || true;
}

function showCart(ctx) {
  const sym = ctx.S.business.currencySymbol || '£';
  if (!ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, 'Your cart is empty. Let\'s find something you\'ll love!'));
  return replyFitting(ctx, formatCart(ctx.conv.cart, sym), { type: 'buttons', text: `🛒 *Your cart*\n\n${formatCart(ctx.conv.cart, sym)}\n\n_Type "remove 2" to remove item 2${itemNotesOn(ctx.S) ? `, or "note 2 ${foodShop(ctx.S) ? 'no onions' : 'your request'}" to add a request` : ''}._`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }, { id: 'clear', title: '🗑️ Empty cart' }] });
}

// ---------- checkout ----------
function startCheckout(ctx) {
  const sym = ctx.S.business.currencySymbol || '£';
  if (!ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, 'Your cart is empty — add something first.'));
  // Website chat visitors have no WhatsApp number: hand the basket to the storefront checkout
  // (Shopify URL-only shops go straight to Shopify's checkout through the normal flow).
  if (String(ctx.conv.waId).startsWith('web:') && ctx.store.type !== 'shopify_public') {
    const cart = Buffer.from(JSON.stringify(ctx.conv.cart.map(({ productId, variantId, quantity, title, price, extras, note }) => ({ productId, variantId, quantity, title, price, ...(extras?.length ? { extras } : {}), ...(note ? { note } : {}) })))).toString('base64url');
    return ctx.reply({ type: 'cta', text: `🛒 ${formatCart(ctx.conv.cart, sym)}\n\nTap below to choose delivery or collection and pay securely.`, buttonText: 'Checkout', url: `${appConfig.publicUrl}/s/${ctx.tenant.id}?cart=${cart}&from=${chatLinkToken(ctx.tenant.id, ctx.conv.waId)}#checkout` });
  }
  // paused, or closed with no time slots to pre-order: say so before asking anything
  const open = orderingState(ctx.S);
  if (!open.ok) {
    ctx.conv.state = 'idle';
    return ctx.reply({ type: 'buttons', text: `${open.message}\n\n_Your cart is saved._`, buttons: [{ id: 'browse', title: '🛍️ Browse' }, { id: 'human', title: '🙋 Ask us' }] });
  }
  const min = Number(ctx.S.ordering.minOrder) || 0;
  if (min && subtotal(ctx.conv.cart) < min) {
    return ctx.reply({ type: 'buttons', text: `Our minimum order is ${money(min, sym)}. Your cart is ${money(subtotal(ctx.conv.cart), sym)}.`, buttons: [{ id: 'browse', title: '🛍️ Add more' }] });
  }
  ctx.conv.data.checkout = {};
  // what they said in a one-message order ("collect at 7pm")
  const pre = ctx.conv.data.prefill;
  if (pre) {
    delete ctx.conv.data.prefill;
    const ful = ctx.S.ordering.fulfilment?.length ? ctx.S.ordering.fulfilment : ['delivery'];
    if (pre.fulfilment && ful.includes(pre.fulfilment)) ctx.conv.data.checkout.fulfilment = pre.fulfilment;
    if (pre.time && !ctx.S.ordering.slots?.enabled) ctx.conv.data.checkout.note = `Wanted for ${pre.time}`;
  }
  if (ctx.conv.data.table && !ctx.conv.data.checkout.note) ctx.conv.data.checkout.note = `Table ${ctx.conv.data.table}`; // scanned a table card
  if (open.message) ctx.reply({ type: 'text', text: open.message }); // busy, or closed but pre-orders are open
  return nextCheckoutStep(ctx);
}

async function nextCheckoutStep(ctx) {
  const co = (ctx.conv.data.checkout ||= {});
  const O = ctx.S.ordering;
  const sym = ctx.S.business.currencySymbol || '£';

  // One-screen checkout form (WhatsApp Flows), when the business has set it up
  if (ctx.store.type !== 'shopify_public' && !co.flowDone && flowCheckoutOn(ctx.S, ctx.conv.waId)) {
    const ful = (O.fulfilment?.length ? O.fulfilment : ['delivery']).filter((f) => FUL_BUTTONS[f]);
    const slots = O.slots?.enabled ? upcomingSlots(O.slots, { timeZone: ctx.S.business.timezone || 'Europe/London', ordering: O }) : [];
    co.flowDone = 'sent';
    co.flowToken = `checkout:${Math.random().toString(36).slice(2, 12)}`;
    ctx.conv.data.slotOptions = slots;
    ctx.conv.state = 'checkout_flow';
    return ctx.reply(flowCheckoutMessage(ctx.S, { fulfilment: co.fulfilment ? [co.fulfilment] : ful, slots, address: ctx.customer.address, token: co.flowToken }));
  }
  if (ctx.store.type === 'shopify_public') {
    // Delivery, tax and payment are chosen on the shop's Shopify checkout
    co.fulfilment = 'online_checkout';
    co.paymentMethod = 'payment_link';
    return showSummary(ctx);
  }
  if (!co.fulfilment) {
    const opts = (O.fulfilment?.length ? O.fulfilment : ['delivery']).filter((f) => FUL_BUTTONS[f]);
    if (opts.length === 1) co.fulfilment = opts[0];
    else {
      ctx.conv.state = 'checkout_fulfilment';
      return ctx.reply({ type: 'buttons', text: 'How would you like to receive your order?', buttons: opts.map((f) => ({ id: `ful:${f}`, title: FUL_BUTTONS[f] })) });
    }
  }
  if (co.fulfilment === 'delivery' && !co.address) {
    ctx.conv.state = 'awaiting_address';
    if (ctx.customer.address) {
      return ctx.reply({ type: 'buttons', text: `Deliver to your saved address?\n\n${ctx.customer.address}`, buttons: [{ id: 'addr:saved', title: '✅ Yes, use this' }, { id: 'addr:new', title: '✏️ New address' }] });
    }
    return ctx.reply({ type: 'text', text: '📍 Please send your *full name and delivery address* (including postcode) in one message — or share your location using 📎 → Location.' });
  }
  if (co.fulfilment === 'delivery' && co.address && (O.deliveryZones || []).length) {
    const q = quote(ctx.tenant, ctx.conv.cart, co);
    if (q.error === 'no_zone') {
      delete co.address;
      ctx.conv.state = 'awaiting_address';
      const pickup = (O.fulfilment || []).includes('pickup');
      return ctx.reply({ type: 'buttons', text: `😔 Sorry, we don't deliver to that area yet (we cover ${(O.deliveryZones || []).map((z) => z.name).filter(Boolean).join(', ') || 'selected areas'}).\n\nSend a different address${pickup ? ' or choose collection' : ''}.`, buttons: pickup ? [{ id: 'ful:pickup', title: FUL_BUTTONS.pickup }, { id: 'cancel', title: '❌ Cancel' }] : [{ id: 'cancel', title: '❌ Cancel' }] });
    }
    if (q.minOrder && q.subtotal < q.minOrder) {
      return ctx.reply({ type: 'buttons', text: `The minimum order for ${q.zone?.name || 'delivery to your area'} is ${money(q.minOrder, sym)}. Your cart is ${money(q.subtotal, sym)}.`, buttons: [{ id: 'browse', title: '🛍️ Add more' }, ...((O.fulfilment || []).includes('pickup') ? [{ id: 'ful:pickup', title: FUL_BUTTONS.pickup }] : [])] });
    }
  }
  const pre = preorderActive(O, { timeZone: ctx.S.business.timezone || 'Europe/London' });
  if ((O.slots?.enabled || pre) && !co.slot) {
    // seasonal pre-orders (Christmas…) offer only their days, each until it's full; otherwise the usual slots
    const slots = pre ? preorderSlots(O, { timeZone: ctx.S.business.timezone || 'Europe/London', countOn: (label) => getDb().prepare("SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND slot = ? AND status != 'cancelled'").get(ctx.tenant.id, label).n })
      : upcomingSlots(O.slots, { timeZone: ctx.S.business.timezone || 'Europe/London', ordering: O });
    if (pre && !slots.length) return ctx.reply({ type: 'buttons', text: `😔 Sorry, ${pre.name} orders are full. Please ask us if anything frees up.`, buttons: [{ id: 'human', title: '🙋 Ask the team' }] });
    if (slots.length) {
      ctx.conv.state = 'checkout_slot';
      ctx.conv.data.slotOptions = slots;
      return ctx.reply({ type: 'list', text: pre ? `🎄 ${pre.name} orders: which day would you like your ${co.fulfilment === 'pickup' ? 'collection' : 'delivery'}?${pre.until ? ` (orders close ${new Date(`${String(pre.until).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })})` : ''}` : `🕒 When would you like your ${co.fulfilment === 'pickup' ? 'collection' : 'delivery'}?`, button: pre ? 'Choose day' : 'Choose time', sections: [{ title: pre ? pre.name.slice(0, 24) : 'Available times', rows: slots.map((x) => ({ id: `slot:${x.id}`, title: x.label.split(' · ')[0], description: x.label.split(' · ')[1] })) }] });
    }
  }
  if (!co.paymentMethod) {
    const opts = availablePaymentMethods(ctx.tenant, ctx.store);
    if (opts.length === 1) co.paymentMethod = opts[0];
    else {
      ctx.conv.state = 'checkout_payment';
      return ctx.reply({ type: 'buttons', text: 'How would you like to pay?', buttons: opts.slice(0, 3).map((m) => ({ id: `pay:${m}`, title: m === 'cod' && co.fulfilment === 'pickup' ? '💵 Pay on collection' : PAY_BUTTONS[m] })) });
    }
  }
  const tips = tipPercents(O);
  if (tips.length && !('tip' in co)) {
    ctx.conv.state = 'checkout_tip';
    const base = Math.max(0, subtotal(ctx.conv.cart));
    return ctx.reply({
      type: 'buttons',
      text: `Would you like to add a tip for the team? 🙏\n_Totally optional. You can also type an amount, e.g. 2._`,
      buttons: [...tips.map((p) => ({ id: `tip:${p}`, title: `${p}% (${money(Math.round(base * p) / 100, sym)})` })), { id: 'tip:0', title: 'No thanks' }],
    });
  }
  const questions = checkoutQuestions(O);
  const answers = (co.answers ||= []);
  if (answers.length < questions.length) {
    const q = questions[answers.length];
    ctx.conv.state = 'checkout_question';
    return q.required
      ? ctx.reply({ type: 'text', text: `❓ ${q.text}` })
      : ctx.reply({ type: 'buttons', text: `❓ ${q.text}\n_Type your answer, or tap Skip._`, buttons: [{ id: 'qskip', title: 'Skip' }] });
  }
  return showSummary(ctx);
}

/**
 * One message, several items: match them to real products, put them in the basket, one tap to check out.
 * Returns false when nothing matched (the message is then answered normally).
 */
async function quickOrder(ctx, text) {
  const split = await splitOrder(ctx.tenant.id, text);
  if (!split.items.length) return false;
  const m = await matchLines(ctx.store, split.items);
  if (!m.matched.length && !m.needsOption.length) return false;
  const sym = ctx.S.business.currencySymbol || '£';
  // items with paid extras (toppings, a required side) go through the extras step, one after another
  const withExtras = siteCartFor(ctx) ? [] : m.matched.filter((x) => groupsFor(ctx.S, x.product).length);
  m.matched = m.matched.filter((x) => !withExtras.includes(x));
  if (withExtras.length && !m.needsOption.length) {
    for (const x of m.matched) addToCart(ctx.conv.cart, { productId: x.product.id, variantId: x.variant?.id ?? null, title: x.variant && x.variant.title !== x.product.title && (x.product.variants || []).length > 1 ? `${x.product.title} (${x.variant.title})` : x.product.title, price: Number(x.variant?.price ?? x.product.price) || 0, quantity: x.quantity });
    const [first, ...rest] = withExtras.map((x) => ({ productId: x.product.id, variantId: x.variant?.id ?? x.product.variants?.[0]?.id, quantity: x.quantity, title: x.product.title }));
    if (rest.length) ctx.conv.data.extrasQueue = rest;
    ctx.conv.data.quickQty = { productId: first.productId, quantity: first.quantity };
    const added = m.matched.map((x) => `${x.quantity} × ${x.product.title}`);
    ctx.reply({ type: 'text', text: `${added.length ? `🛒 Added ${added.join(', ')}.\n` : ''}Now let's set up your *${first.title}*${first.quantity > 1 ? ` (× ${first.quantity})` : ''}${rest.length ? `, then ${rest.map((r) => r.title).join(', ')}` : ''} 👇` });
    return chooseVariant(ctx, first.productId, first.variantId);
  }
  m.matched.push(...withExtras); // a size to pick first: the extras come with the normal steps after it
  for (const x of m.matched) {
    addToCart(ctx.conv.cart, { productId: x.product.id, variantId: x.variant?.id ?? null, title: x.variant && x.variant.title !== x.product.title && (x.product.variants || []).length > 1 ? `${x.product.title} (${x.variant.title})` : x.product.title, price: Number(x.variant?.price ?? x.product.price) || 0, quantity: x.quantity });
  }
  ctx.conv.data.reminded = false;
  if (split.fulfilment) ctx.conv.data.prefill = { fulfilment: split.fulfilment, ...(split.time ? { time: split.time } : {}) };
  else if (split.time) ctx.conv.data.prefill = { time: split.time };
  const lines = m.matched.map((x) => `• ${x.quantity} × ${ctx.conv.cart.find((i) => i.productId === x.product.id && (i.variantId ?? null) === (x.variant?.id ?? null))?.title || x.product.title} – ${money((Number(x.variant?.price ?? x.product.price) || 0) * x.quantity, sym)}`);
  const missing = m.missing.map((l) => (l.soldOut ? `${l.soldOut} (sold out)` : l.name));
  const parts = [
    lines.length ? `🛒 I've added:\n${lines.join('\n')}\n\nBasket: *${money(subtotal(ctx.conv.cart), sym)}*` : '',
    missing.length ? `❓ I couldn't find: ${missing.join(', ')}. Type it another way, or tap Browse.` : '',
    split.fulfilment || split.time ? `📝 Noted: ${[split.fulfilment === 'pickup' ? 'collection' : split.fulfilment, split.time && `for ${split.time}`].filter(Boolean).join(' ')}.` : '',
  ].filter(Boolean);
  if (m.needsOption.length) {
    // ask for the option of the first item that has several; the others can be picked after
    const first = m.needsOption[0];
    ctx.conv.data.quickQty = { productId: first.product.id, quantity: first.quantity };
    ctx.reply({ type: 'text', text: [...parts, `Which option for *${first.product.title}*?${m.needsOption.length > 1 ? ` (Then: ${m.needsOption.slice(1).map((x) => x.product.title).join(', ')}.)` : ''}`].join('\n\n') });
    return showProduct(ctx, first.product.id);
  }
  ctx.conv.state = 'idle';
  return ctx.reply({ type: 'buttons', text: `${parts.join('\n\n')}\n\nAll correct?`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'cart', title: '✏️ Change basket' }, { id: 'browse', title: '🛍️ Add more' }] });
}

/** The one-screen checkout form came back: fill in what it gave, then carry on with the normal checkout. */
function flowCheckoutAnswer(ctx, r = {}) {
  const co = ctx.conv.data.checkout;
  if (!co || co.flowToken !== r.flow_token || !ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, 'That form has expired – type *checkout* to start again.'));
  co.flowDone = true;
  const O = ctx.S.ordering;
  const allowed = (O.fulfilment?.length ? O.fulfilment : ['delivery']).filter((f) => FUL_BUTTONS[f]);
  if (allowed.includes(r.fulfilment)) co.fulfilment = r.fulfilment;
  const address = String(r.address || '').trim().slice(0, 500);
  if (co.fulfilment === 'delivery' && address.length >= 8) {
    co.address = address;
    updateCustomer(ctx.tenant.id, ctx.conv.waId, { address });
    ctx.customer.address = address;
  }
  const slot = (ctx.conv.data.slotOptions || []).find((x) => x.id === r.slot);
  if (slot) { co.slot = slot; delete ctx.conv.data.slotOptions; }
  const note = String(r.note || '').trim().slice(0, 300);
  if (note) co.note = note;
  return nextCheckoutStep(ctx);
}

/** An answer to a checkout question (typed), or a skip (null). */
function answerQuestion(ctx, text) {
  const co = ctx.conv.data.checkout;
  const q = checkoutQuestions(ctx.S.ordering)[(co.answers ||= []).length];
  if (!q) return nextCheckoutStep(ctx);
  if (text === null && q.required) return ctx.reply({ type: 'text', text: `This one is needed for your order, please answer: ${q.text}` });
  co.answers.push({ question: q.text, answer: text === null ? '' : String(text).trim().slice(0, 300) });
  return nextCheckoutStep(ctx);
}

/**
 * WhatsApp cuts a button message's text at 1024 characters – a big basket lost the Total, address and payment
 * (WhatsApp QA, Dec 2026). Too long: the item lines go first as their own text message, the buttons keep the rest.
 */
export function replyFitting(ctx, itemsText, msg) {
  if (String(msg.text || '').length <= 1000 || !itemsText || !msg.text.includes(itemsText)) return ctx.reply(msg);
  ctx.reply({ type: 'text', text: `🧾 *Your items*\n${itemsText}` });
  let text = msg.text.replace(itemsText, '🧾 Items: see the message above');
  if (text.length > 1000) text = text.replace(/\n*(🏷️ Have a promo code\?[^\n]*|📝 Want to add a note[^\n]*)/g, '');
  return ctx.reply({ ...msg, text: text.slice(0, 1020) });
}

function showSummary(ctx, intro) {
  const co = ctx.conv.data.checkout;
  const O = ctx.S.ordering;
  const sym = ctx.S.business.currencySymbol || '£';
  // the owner changed a price or hid an item since it went in the basket: the summary shows today's facts (QA round 3)
  const changed = refreshManualCart(ctx.tenant, ctx.conv.cart);
  if (!ctx.conv.cart.length) return showCart(ctx);
  if (changed.length) intro = `⚠️ ${changed.join('\n⚠️ ')}${intro ? `\n\n${intro}` : ''}`;
  let q = quote(ctx.tenant, ctx.conv.cart, co, { waId: ctx.conv.waId });
  // a code that stopped applying (the basket went under its minimum spend…): say why it went, never drop it silently
  if (co.promoCode && !q.promo) {
    const v = validatePromo(ctx.tenant, co.promoCode, { sub: subtotal(ctx.conv.cart), waId: ctx.conv.waId });
    intro = `⚠️ Code *${co.promoCode}* has been removed${v.reason ? ` – ${v.reason.replace(/\.$/, '')}` : ''}.${intro ? `\n${intro}` : ''}`;
    delete co.promoCode;
    q = quote(ctx.tenant, ctx.conv.cart, co, { waId: ctx.conv.waId });
  }
  const extras = `${q.serviceFee ? `\n${q.serviceLabel}: ${money(q.serviceFee, sym)}` : ''}${q.tip ? `\nTip: ${money(q.tip, sym)} 🙏` : ''}`;
  // …and closed right now by the hours written in their About / FAQ: say so before they place it
  const ready = [readyText(ctx.S, { fulfilment: co.fulfilment, slot: co.slot }), co.slot ? '' : closedNowNote(ctx.S)].filter(Boolean).join('\n');
  const answered = (co.answers || []).filter((a) => a.answer).map((a) => `\n❓ ${a.question} ${a.answer}`).join('');
  ctx.conv.state = 'checkout_confirm';
  const hints = [((O.promoCodes || []).length || ctx.S.loyalty?.enabled || ctx.S.vouchers?.enabled || ctx.S.referral?.enabled || typeof ctx.store.checkDiscountCode === 'function') && !q.promo && !co.storeCode ? '🏷️ Have a promo code? Type it now.' : '', O.askNote !== false && !co.note ? '📝 Want to add a note (gift message, instructions)? Just type it.' : ''].filter(Boolean).join('\n');
  return replyFitting(ctx, formatCart(ctx.conv.cart, sym), {
    type: 'buttons',
    header: 'Order summary',
    text: `${intro ? intro + '\n\n' : ''}${formatCart(ctx.conv.cart, sym)}${q.discount ? `\nDiscount (${q.promo.code}): -${money(q.discount, sym)}` : ''}${co.storeCode ? `\n🏷️ Code ${co.storeCode}: taken off ${co.fulfilment === 'online_checkout' ? 'at checkout' : 'by the shop – the final total is on your confirmation'}` : ''}${co.fulfilment === 'delivery' ? `\nDelivery: ${q.deliveryFee ? money(q.deliveryFee, sym) : 'FREE'}` : ''}${co.fulfilment === 'online_checkout' ? '\n_Delivery is added at checkout._' : `${extras}\n*Total: ${money(q.total, sym)}*`}\n\n${co.fulfilment === 'online_checkout' ? '🚚 You’ll choose delivery and pay securely on our website checkout.' : co.fulfilment === 'delivery' ? `🚚 Deliver to: ${co.address}` : `🏬 Collection${O.pickupAddress ? ` from ${O.pickupAddress}` : ''}`}${co.slot ? `\n🕒 ${co.slot.label}` : ''}${ready ? `\n${ready}` : ''}${co.fulfilment === 'online_checkout' ? '' : `\n💳 Payment: ${paymentLabel(co.paymentMethod)}`}${answered}${co.note ? `\n📝 Note: ${co.note}` : ''}${hints ? `\n\n${hints}` : ''}`,
    buttons: [{ id: 'confirm', title: co.fulfilment === 'online_checkout' ? '✅ Go to checkout' : '✅ Place order' }, { id: 'cart', title: '✏️ Edit cart' }, { id: 'cancel', title: '❌ Cancel' }],
  });
}

async function confirmOrder(ctx) {
  const co = ctx.conv.data.checkout;
  if (ctx.conv.state !== 'checkout_confirm' || !co?.paymentMethod) return startCheckout(ctx);
  if (!ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, 'Your cart is empty.'));
  // the last Place order was refused (slot passed, price changed, code gone): the old summary is stale – show it again
  // first, never place on a second tap (QA round 4: the second tap placed an ASAP order after the slot expired)
  if (co.mustReview) { delete co.mustReview; return showSummary(ctx); }
  try {
    const { messages } = await placeOrder({ tenant: ctx.tenant, store: ctx.store, conv: ctx.conv, customer: ctx.customer, fulfilment: co.fulfilment, paymentMethod: co.paymentMethod, address: co.address, send: ctx.rawSend });
    messages.forEach((m) => ctx.reply(m));
  } catch (e) {
    console.error(`[order] tenant=${ctx.tenant.id}`, e.message);
    if (e.userMessage) {
      if (e.slotGone) { ctx.reply({ type: 'text', text: e.userMessage }); return nextCheckoutStep(ctx); }
      if (ctx.conv.data.checkout) ctx.conv.data.checkout.mustReview = true;
      return ctx.reply({ type: 'buttons', text: e.userMessage, buttons: [{ id: 'confirm', title: '🧾 See summary' }, { id: 'cart', title: '🛒 View cart' }, { id: 'human', title: '🙋 Talk to us' }] });
    }
    ctx.reply({ type: 'buttons', text: 'Sorry, something went wrong while placing your order. Please try again, or talk to our team.', buttons: [{ id: 'confirm', title: '🔁 Try again' }, { id: 'human', title: '🙋 Talk to us' }] });
  }
}

function setAddress(ctx, text) {
  let address = String(text).trim().slice(0, 500);
  // the postcode we asked for after a shared location / an address without one: put the two together (QA round 2:
  // "E8 3RH" alone was "too short")
  const pendingAddr = ctx.conv.data.checkout?.addrNoPostcode;
  if (pendingAddr) {
    delete ctx.conv.data.checkout.addrNoPostcode;
    if (outwardCode(address) && address.length <= 10) address = `${pendingAddr}\n${address.toUpperCase()}`.slice(0, 500);
  }
  if (address.length < 8) return ctx.reply({ type: 'text', text: 'That address looks too short — please include your name, street, town and postcode.' });
  const zones = ctx.S.ordering?.deliveryZones || [];
  // zones by UK postcode and no postcode at all: ask for it, rather than "we don't deliver there"
  const ukZones = zones.some((z) => (z.postcodes || []).some((p) => /^[A-Z]{1,2}\d?[A-Z\d]?$/i.test(String(p).replace(/\s+/g, ''))));
  if (ukZones && !outwardCode(address) && !partialOutward(address) && !matchZone(zones, address)) {
    ctx.conv.data.checkout.addrNoPostcode = address;
    return ctx.reply({ type: 'text', text: "📍 Thanks! Could you add the *postcode* (e.g. E8 1AB)? I need it to check we deliver there." });
  }
  ctx.conv.data.checkout.address = address;
  // only an address we deliver to is kept for next time (not a question typed at this step, not one outside the zones)
  if (!zones.length || matchZone(zones, address)) {
    updateCustomer(ctx.tenant.id, ctx.conv.waId, { address });
    ctx.customer.address = address;
  }
  return nextCheckoutStep(ctx);
}

// ---------- enquiries & bookings shops ----------
/** The AI said something is booked/confirmed – it can't book, so that would be a promise nobody made. */
// "I've removed the Rhino arms", "I've updated your basket", "your cart now has 1 pepperoni" – the AI claiming a basket change
export const FAKE_CART_CHANGE = /\b(i('ve| have)|i've now|i)\s+(just\s+)?(removed|deleted|taken (it |that |them )?(off|out)|updated|changed|reduced|adjusted|amended|added)\b|\b(cart|basket|order)\b[^.\n]{0,40}\b(has been|is now|now (has|shows|contains))\b|\bupdated (your |the )?(cart|basket|order)\b|\bi('ll| will)\s+(just\s+)?(update|change|add|remove|take|put|reduce|increase|adjust|set|bring|drop|swap|knock)\b|\b(i've|i have)\s+(set|brought|dropped|swapped|knocked)\b|\b(cart|basket)\b[^.\n]{0,30}\bwill (now )?(have|contain|show)\b/i;
export const FAKE_BOOKING =/\b(you('| a)re (all )?(booked|confirmed|scheduled)|(appointment|booking|reservation|slot|table)\b[^.\n]{0,70}\b(is|has been|now|are)\s+(all\s+)?(set|booked|confirmed|reserved|scheduled)|i('ve| have) (booked|reserved|scheduled|confirmed)|(would you like|shall i|do you want me) to (confirm|book|reserve) (this|that|it|the|your))\b/i;
/** Payment typed instead of tapped → 'cod' | 'payment_link' | 'bank_transfer' | null. */
export function typedPayment(t) {
  if (/\?\s*$/.test(t) || t.length > 50) return null;
  if (/\b(bank|transfer|bacs)\b/.test(t)) return 'bank_transfer';
  if (/\b(cash|cod)\b/.test(t)) return 'cod';
  if (/\b(card|online|link|stripe|apple pay|google pay|debit|credit)\b/.test(t)) return 'payment_link';
  return null;
}
/**
 * A time typed at the slot step → the slot it falls in (today unless "tomorrow"), or the first one for "asap".
 * slots: [{ id: 'YYYY-MM-DD|17:30-18:00', label }] in date order. null if nothing fits (the list stays up).
 */
export function typedSlot(slots, t) {
  if (!slots.length || t.length > 40) return null;
  if (/^(asap|as soon as possible|soonest|earliest|first( one)?|now)\b/.test(t)) return slots[0];
  const m = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/);
  if (!m) return null;
  let h = Number(m[1]);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (!m[3] && h >= 1 && h <= 9) h += 12; // "at 7" for a takeaway means the evening
  const want = h * 60 + Number(m[2] || 0);
  const firstDay = slots[0].id.split('|')[0];
  const pool = /\btomorrow\b/.test(t) ? slots.filter((s) => /^Tomorrow/.test(s.label))
    : slots.some((s) => /^Today/.test(s.label)) ? slots.filter((s) => /^Today/.test(s.label)) : slots.filter((s) => s.id.startsWith(`${firstDay}|`));
  const toMin = (x) => { const [hh, mm] = String(x || '').split(':').map(Number); return hh * 60 + (mm || 0); };
  return pool.find((s) => {
    const [a, b] = String(s.id.split('|')[1]).split('-');
    const start = toMin(a);
    const end = b ? toMin(b) : start + 1;
    return want >= start && want < Math.max(end, start + 1);
  }) || null;
}
/** "STOP", "unsubscribe me", "stop sending me messages", "please stop" – an opt-out, not a search. */
export const OPT_OUT = /^(?:please\s+)?(?:stop|unsubscribe|opt\s?out)(?:\s+(?:me|sending|messaging|messages?|texts?|offers?|promotions?|marketing|please|now|it|these|them|all|from|this|list|thanks|thank you))*[\s.!]*$/;
/** Starts like a question even without a "?" ("what time do you close", "do you deliver to Croydon"). */
const ASKS_SOMETHING = /^(how|what|whats|what's|when|where|why|do|does|did|is|are|can|could|will|would|which|who|have you|has)\b/;
/** Delivery or collection, from what the shop offers (one or both). */
const fulOptions = (O) => ((O?.fulfilment?.length ? O.fulfilment : ['delivery'])).filter((f) => FUL_BUTTONS[f]);
/** "actually make it collection" / "I'll collect" / "delivery please" typed during checkout → that option, if offered. */
function typedFulfilment(ctx, t) {
  if (/\?\s*$/.test(t) || ASKS_SOMETHING.test(t) || t.length > 60) return null;
  const f = /\b(collect(ion|ing)?|pick ?up|pick it up|i'?ll come (and get|for) it)\b/.test(t) ? 'pickup' : /\b(deliver(y|ed)?|bring it)\b/.test(t) ? 'delivery' : null;
  return f && fulOptions(ctx.S.ordering).includes(f) ? f : null;
}
export const OFFER_TO_BOOK =/\b(would you like|shall i|do you want me) to (book|reserve) (this|that|it|the|your|one|a)\b[^?\n]*\??/gi;
/** Someone asks to book while bookings aren't switched on: take their details for the team instead of pretending. */
export const WANTS_BOOKING = /(^|\b(i'?d like to|i would like to|i want to|can i|could i|please|let me|i need to|want to)\s+)(book|make an? (appointment|booking)|get an appointment|reserve)\b/;
async function makeQuote(ctx) {
  const Qd = ctx.conv.data.quote || {};
  ctx.conv.state = 'idle';
  ctx.conv.data.quote = null;
  const phone = Qd.phone || json(ctx.customer?.attributes, {})?.phone || waPhone(ctx.conv.waId);
  const { quote, auto, message } = await createQuote(ctx.tenant, { waId: ctx.conv.waId, name: ctx.customer?.name, email: Qd.email || ctx.customer?.email, phone, request: Qd.request }, { fromChat: true });
  if (auto) return ctx.reply({ type: 'text', text: message }); // fully priced and the shop allows it: the quote now
  const hours = Math.max(1, Number(ctx.S.quotes?.replyHours) || 24);
  return ctx.reply({ type: 'text', text: `📝 Thanks! Your quote request *Q-${quote.number}* is in. We'll send your quote within ${hours} hours${quote.email ? ', here and by email' : ' here'}.` });
}

function askQuiz(ctx, Q, i, intro) {
  const q = Q.questions[i];
  const text = `${intro ? `🧭 ${intro}\n\n` : ''}*${i + 1}/${Q.questions.length}* ${q.q}`;
  if (q.options.length <= 3) return ctx.reply({ type: 'buttons', text, buttons: q.options.map((o, j) => ({ id: `qz:${i}:${j}`, title: o.slice(0, 20) })) });
  return ctx.reply({ type: 'list', text, button: 'Choose', sections: [{ title: 'Answers', rows: q.options.map((o, j) => ({ id: `qz:${i}:${j}`, title: o.slice(0, 24) })) }] });
}

function openTicket(ctx) {
  const T = ctx.conv.data.ticket || {};
  ctx.conv.state = 'idle';
  ctx.conv.data.ticket = null;
  const phone = T.phone || json(ctx.customer?.attributes, {})?.phone || waPhone(ctx.conv.waId);
  const tk = createTicket(ctx.tenant, { waId: ctx.conv.waId, name: ctx.customer?.name, email: T.email || ctx.customer?.email, phone, description: T.description, channel: String(ctx.conv.waId).startsWith('web:') ? 'website' : 'whatsapp' });
  import('../ai/direct.js').then(({ summarizeChat }) => summarizeChat(ctx.tenant, ctx.conv.waId)).then((s) => s && getDb().prepare('UPDATE tickets SET summary = ? WHERE id = ?').run(s, tk.id)).catch(() => {});
  const team = teamStatus(ctx.S);
  return ctx.reply({ type: 'text', text: `🎫 Ticket *#${tk.number}* is open. ${team.open ? `We aim to reply within ${tk.hours} hour${tk.hours > 1 ? 's' : ''}` : `Our team is away now – back ${team.next || 'soon'} – and will pick it up then`}. You'll get updates here${tk.email ? ' and by email' : ''}.\n\nAsk "ticket ${tk.number}" any time for an update.` });
}

function appointmentRequest(ctx, intro) {
  const url = ctx.S.business.bookingUrl;
  if (url) {
    ctx.reply({ type: 'cta', text: intro || 'You can pick a time and book online here.', buttonText: String(ctx.S.business.bookingLinkText || 'Book online').slice(0, 20), url });
    return ctx.reply(leadOffer(ctx, 'Appointment request', 'Or would you like our team to arrange it with you?'));
  }
  // an offer, not a promise: nothing goes to the team until they tap (Grok QA, Dec 2026: "I'll pass your request to the
  // team" for a table at a takeaway that takes no bookings, at a time it's closed)
  if (!takesBookings(ctx.S)) return ctx.reply(leadOffer(ctx, 'Booking question', intro || "I can't make bookings in this chat, and I can't see that we take bookings or reservations. Would you like me to ask the team for you?"));
  ctx.reply({ type: 'text', text: intro || "I can't confirm appointments in this chat myself, but I can pass your request to the team so they can confirm a time with you. 🙂" });
  return leadAction(ctx, 'call:Appointment request');
}

function servicesReply(ctx) {
  const sym = ctx.S.business.currencySymbol || '£';
  const list = (ctx.S.bookings?.services || []).filter((s) => s?.name).slice(0, 10);
  const lines = list.map((s) => `• ${s.name}${Number(s.price) ? ` – ${money(Number(s.price), sym)}` : ''}${Number(s.minutes) ? ` (${s.minutes} min)` : ''}`);
  const buttons = [bookingsEnabled(ctx.S) ? { id: 'bstart', title: '📅 Book now' } : null, { id: 'bmine', title: '🗓️ My booking' }, { id: 'human', title: '🙋 Talk to a person' }].filter(Boolean);
  return ctx.reply({ type: 'buttons', text: `${lines.length ? `Here's what we offer:\n${lines.join('\n')}\n\n` : ''}I can book you in, show your booking, or pass your question to the team.`, buttons });
}

function bookInfo(ctx) {
  if (!ctx.S.business.bookingUrl && !ctx.S.business.bookingInfo && leadSettings(ctx.S).enabled) return appointmentRequest(ctx);
  const url = ctx.S.business.bookingUrl || ctx.S.business.website;
  const text = ctx.S.business.bookingInfo || `You can book online${url ? ' here' : ''}. Tell me what you're interested in and I'll point you to the right page.`;
  if (url) return ctx.reply({ type: 'cta', text, buttonText: String(ctx.S.business.bookingLinkText || 'Book online').slice(0, 20), url });
  return ctx.reply(mainMenu(ctx, text));
}

// ---------- order status ----------
const realPhone = (ctx) => (String(ctx.conv.waId).startsWith('web:') ? null : ctx.conv.waId); // website chat has no phone
const fmtDay = (iso) => { try { return new Date(iso).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }); } catch { return ''; } };
function liveOrderText(live) {
  const t = live.tracking?.length ? `\nTracking: ${live.tracking.map((x) => [x.company, x.number].filter(Boolean).join(' ') + (x.url ? `\n${x.url}` : '')).join('\n')}` : '';
  const when = live.deliveredAt ? `\nDelivered: ${fmtDay(live.deliveredAt)}` : live.estimatedDeliveryAt ? `\nExpected: ${fmtDay(live.estimatedDeliveryAt)}` : '';
  return `📦 Order *${live.name}*\nStatus: ${live.status || 'processing'}${when}\nPayment: ${live.payment || '-'}${t}`;
}

// stores whose order look-up asks for the email / postcode on the order before showing it
const VERIFYING_STORES = new Set(['shopify', 'woocommerce']);
/** One wording whether or not the order exists, so the reply can't be used to find real order numbers. */
const verifyAsk = (ref, what) => `To look up order *${String(ref).toUpperCase().slice(0, 20)}* and keep everyone's details private, please type the ${what === 'mobile' ? '*mobile number*' : '*email address* or *postcode*'} used on the order.`;
/** Does this message look like the proof we asked for? A question or "can I talk to someone" leaves the check instead. */
const looksLikeProof = (text, what) => (what === 'mobile' ? /\d[\d\s-]{6,}\d/.test(text) : /@|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(text)) && String(text).length < 120;

async function orderStatus(ctx, ref) {
  const sym = ctx.S.business.currencySymbol || '£';
  if (ref) {
    const live = await ctx.store.getOrderStatus(ref, realPhone(ctx), orderProof(ctx.conv) || undefined).catch(() => null);
    if (live?.unavailable) {
      return ctx.reply(mainMenu(ctx, `I can't look up website orders in this chat yet. Your order confirmation email has a link to track order ${ref}, or type *human* and our team will check for you.`));
    }
    if (live?.verify) {
      // Found it, but we can't tell it's theirs: ask for the email or postcode on the order (privacy).
      ctx.conv.state = 'order_verify'; ctx.conv.data.verifyAskedAt = Date.now();
      ctx.conv.data.orderVerify = { ref: String(ref), tries: 0 };
      return ctx.reply({ type: 'text', text: verifyAsk(ref, 'email') });
    }
    if (live) return ctx.reply({ type: 'text', text: liveOrderText(live) });
    // a shop that checks orders by email / postcode: an unknown number gets the very same question, so the reply never
    // tells anyone which order numbers exist (Grok QA, Dec 2026: "I found order WA-15" vs "couldn't find WA-1")
    if (VERIFYING_STORES.has(ctx.S.store?.type) && !ordersFor(ctx.tenant.id, ctx.conv, { limit: 20, view: true }).some((o) => sameOrderRef(o.store_order_name, ref))) {
      ctx.conv.state = 'order_verify'; ctx.conv.data.verifyAskedAt = Date.now();
      ctx.conv.data.orderVerify = { ref: String(ref), tries: 0 };
      return ctx.reply({ type: 'text', text: verifyAsk(ref, 'email') });
    }
  }
  const orders = ordersFor(ctx.tenant.id, ctx.conv, { limit: ref ? 20 : 3, view: true });
  const match = ref ? orders.filter((o) => sameOrderRef(o.store_order_name, ref)) : orders;
  if (!match.length && ref) {
    // an order placed somewhere else (another phone, the order page): show it once they confirm the mobile number on it
    // …and a number that doesn't exist gets the same question (no "found" / "not found" difference to probe)
    const other = getDb().prepare('SELECT id, store_order_name FROM orders WHERE tenant_id = ? ORDER BY id DESC LIMIT 500').all(ctx.tenant.id).find((o) => sameOrderRef(o.store_order_name, ref));
    ctx.conv.state = 'order_verify_local'; ctx.conv.data.verifyAskedAt = Date.now();
    ctx.conv.data.orderVerifyLocal = { id: other?.id ?? null, tries: 0 };
    return ctx.reply({ type: 'buttons', text: verifyAsk(ref, 'mobile'), buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'menu', title: 'Cancel' }] });
  }
  if (!match.length) {
    return ctx.reply(mainMenu(ctx, ref ? `I couldn't find order ${ref}. Please check the number on your receipt, or type *human* to ask our team.` : "To check an order, type its number – it's on your receipt (for example *order WA-12*)."));
  }
  ctx.reply({
    type: 'text',
    text: match.map((o) => `📦 *${o.store_order_name}* — ${STATUS_TEXT[o.status] || o.status}\n${money(o.subtotal, sym)} · ${o.payment_status}${o.checkout_url && o.payment_status !== 'paid' ? `\nPay: ${o.checkout_url}` : ''}`).join('\n\n'),
  });
  // still changeable (not being prepared yet): cancel or a new address, right here
  const open = match.find((o) => ownsOrder(ctx.conv, o) && orderChangeButtons(o).length);
  if (open) ctx.reply({ type: 'buttons', text: `Need to change order *${open.store_order_name || '#' + open.id}*? You can until we start preparing it.`, buttons: orderChangeButtons(open) });
}

/** The mobile number on an order placed elsewhere: matches → the order is linked to this chat and shown. */
function verifyLocalOrder(ctx, text) {
  const v = ctx.conv.data.orderVerifyLocal;
  const o = v && getDb().prepare('SELECT id, wa_id, store_order_name FROM orders WHERE tenant_id = ? AND id = ?').get(ctx.tenant.id, v.id);
  const d = String(text).replace(/\D/g, '');
  const typed = d.startsWith('0') ? `44${d.slice(1)}` : d;
  if (o && typed.length >= 9 && String(o.wa_id).replace(/\D/g, '') === typed) {
    ctx.conv.state = 'idle'; delete ctx.conv.data.orderVerifyLocal;
    // see only: knowing someone's mobile number must not let you cancel or redirect their order (QA round 4)
    ctx.conv.data.viewOrders = [...new Set([...(ctx.conv.data.viewOrders || []), o.id])].slice(-10);
    return orderStatus(ctx, o.store_order_name);
  }
  v.tries = (v.tries || 0) + 1;
  if (v.tries >= 3) { ctx.conv.state = 'idle'; delete ctx.conv.data.orderVerifyLocal; return ctx.reply(mainMenu(ctx, "Sorry, that number doesn't match the order. Type *human* and our team will help.")); }
  return ctx.reply({ type: 'buttons', text: "That number doesn't match the order. Please type the mobile number you gave when ordering.", buttons: [{ id: 'menu', title: 'Cancel' }] });
}

async function verifyOrder(ctx, text) {
  const v = ctx.conv.data.orderVerify;
  const live = await ctx.store.getOrderStatus(v.ref, realPhone(ctx), String(text).trim().slice(0, 200)).catch(() => null);
  if (live && !live.verify && !live.unavailable) {
    ctx.conv.state = 'idle'; delete ctx.conv.data.orderVerify;
    return ctx.reply({ type: 'text', text: liveOrderText(live) });
  }
  v.tries = (v.tries || 0) + 1;
  if (v.tries >= 3) {
    ctx.conv.state = 'idle'; delete ctx.conv.data.orderVerify;
    return ctx.reply(mainMenu(ctx, "Sorry, those details don't match that order. Type *human* and our team will help you."));
  }
  return ctx.reply({ type: 'text', text: "That doesn't match the order. Please try the email address or postcode you used when ordering (or type *menu* to stop)." });
}

// ---------- AI ----------
/**
 * The AI may end a question with [CHOICES: a | b | c] – those become tappable buttons (WhatsApp: max 3, 20 chars).
 * Tapping one sends that text back as the customer's answer ("say:" action).
 */
export function extractShow(answer, sections = []) {
  const m = String(answer || '').match(/\[SHOW:\s*([^\]]{2,80})\]/i);
  const text = String(answer || '').replace(/\s*\[SHOW:[^\]]*\]/gi, '').trim();
  if (!m) return { text, show: null };
  const want = m[1].trim().toLowerCase();
  const hit = sections.find((s) => s.toLowerCase() === want) || sections.find((s) => s.toLowerCase().includes(want) || want.includes(s.toLowerCase()));
  return { text, show: hit || null };
}
export function extractChoices(answer) {
  // the model sometimes writes its own buttons: a last line like "[ Yes ] [ No ]" → real buttons
  const br = String(answer || '').match(/\n\s*((?:\[\s*[^\[\]\n]{1,30}?\s*\]\s*){2,4})$/);
  // …or "[ Yes, check stock | No, thanks ]" (pipes inside one bracket, without the CHOICES: label)
  const piped = br ? null : String(answer || '').match(/\n?[ \t]*\[\s*([^\[\]\n|]{1,30}(?:\|[^\[\]\n|]{1,30}){1,3})\]\s*$/);
  if (piped && !/^\s*CHOICES?:/i.test(piped[1])) answer = `${String(answer).slice(0, piped.index)}\n[CHOICES: ${piped[1]}]`;
  if (br && !/\[CHOICES?:/i.test(br[1])) answer = `${String(answer).slice(0, br.index)}\n[CHOICES: ${[...br[1].matchAll(/\[\s*([^\]]+?)\s*\]/g)].map((x) => x[1]).join(' | ')}]`;
  const m = String(answer || '').match(/\n*\s*\[CHOICES?:\s*([^\]]*)\]\s*$/i);
  if (!m) return { text: String(answer || '').replace(/\[CHOICES?:[^\]]*\]/gi, '').trim(), choices: [] };
  let choices = [...new Set(m[1].split('|').map((c) => c.replace(/\s+/g, ' ').trim()).filter((c) => c && c.length <= 40))].slice(0, 3);
  if (senselessChoices(choices) || choices.length < 2) choices = []; // one lone button ("[Tourist]") is not a choice
  return { text: String(answer).slice(0, m.index).trim(), choices };
}
/**
 * Buttons that can't be a real answer to one question: "Yes" mixed with other things ("Yes | Monday | Saturday"),
 * or two or more bare filler words ("Type | Range | Yes"). Those are dropped and the reply goes without buttons.
 */
const YESNO = /^(yes|no|yeah|nope|sure|ok(ay)?)\b/i;
const FILLER = /^(yes|no|type|range|option|options|other|more|details|info|information|price|prices|item|items|product|products|service|services|category|size|colour|color|style|model|brand|date|time|day|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)$/i;
export function senselessChoices(choices) {
  if (choices.length < 2) return false;
  const bare = (c) => FILLER.test(c.replace(/[^\p{L}\s]/gu, '').trim());
  if (choices.some((c) => YESNO.test(c)) && choices.some((c) => !YESNO.test(c) && bare(c))) return true;
  return choices.filter(bare).length >= 2 && !choices.every((c) => /^(mon|tue|wed|thu|fri|sat|sun)/i.test(c)) && !choices.every((c) => YESNO.test(c));
}
/**
 * Drops buttons that aren't grounded: one naming something the shop's information, the reply and the customer never
 * mention ("Yoga class" at a boxing gym), and a question the reply has just answered ("Is it £50?", "How long is it?").
 * Action buttons (call me back, quote, ticket…) always stay. Fewer than 2 left → no buttons.
 */
const GENERIC = new Set('above adult adults afternoon asap below beginner between big budget cheap cheaper child children couple evening experienced family friend friends gift gifts group kids large little medium morning myself people person quick single small someone soon teen teenager teens urgent weekday weekdays weekend weekends under over about after again also another anything appointment appointments area areas available basic before book booked booking bookings browse business call callback cancel change check choose class classes collection come contact cost costs could date dates day days deal deals delivery details different done each else email enquire enquiry every everything exact explore find first free from full general give help hours info information just know later learn less list location looking main maybe menu message more most much need next nothing offer offers online only open option options order orders other others over phone please premium price prices pricing quote quotes range read request same says send service services share show something special specific standard start still stuff suggest talk team tell than thank thanks that them then there these they thing things this time times today tomorrow type types view visit want week what when where which with would your yours yourself'.split(' '));
const ACTION = /call\s*(me)?\s*back|callback|phone me|ring me|e-?mail me|brochure|send (me )?(the )?details|quote|ticket|talk to|a person|human|ask the team/i;
export function groundedChoices(choices, { answer = '', known = '', sym = '' } = {}) {
  if (!choices.length) return choices;
  const k = String(known).toLowerCase();
  const a = String(answer);
  const hasWord = (w) => k.includes(w) || (w.length > 5 && k.includes(w.slice(0, w.length - 2))) || (w.endsWith('s') && k.includes(w.slice(0, -1)));
  // answers about the customer (age, budget, group size, dates, who it's for) aren't the shop's offerings to check
  const aboutCustomer = /\b(how old|age|budget|spend|how many|group size|when|what date|which (day|date|month)|who is it for|who's it for|for you or)\b/i.test(a);
  const kept = choices.filter((c) => {
    if (ACTION.test(c)) return true;
    if (sym && /[£$€]/.test(c) && !c.includes(sym)) return false; // "$50-$100" at a UK cleaner
    // "Next Friday", "This summer": a date the shop never offered (a dated answer to "when?" is fine)
    if (!aboutCustomer && /\b(next|this) (mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(c) && !k.includes(c.toLowerCase())) return false;
    if (/\d/.test(c) && !/£/.test(c) && !/\?\s*$/.test(c)) return true; // "8 to 12", "2 people", "June"-like answers with numbers
    // a question the reply already answered
    if (/\?\s*$/.test(c)) {
      const price = c.match(/£\s?\d[\d,.]*/);
      if (price && a.includes(price[0].replace(/\s/g, ''))) return false;
      if (/^how (long|much)\b/i.test(c) && (/£\s?\d/.test(a) && /how much/i.test(c) || /\b\d+(\.\d+)?\s*(min|minute|hour|hr|day|week)s?\b/i.test(a) && /how long/i.test(c))) return false;
    }
    if (aboutCustomer || /£/.test(c)) return true;
    const words = c.toLowerCase().replace(/[^\p{L}\s'-]/gu, ' ').split(/\s+/).filter((w) => w.length >= 4 && !GENERIC.has(w));
    return words.every(hasWord);
  });
  return kept.length === choices.length ? choices : kept.length >= 2 ? kept : [];
}
const choiceButtons = (text, choices, topic = 'general') => ({ type: 'buttons', text, buttons: choices.map((c) => ({
  id: /\b(open|raise|log|create|submit)\s+(a\s+)?(support\s+)?ticket\b/i.test(c) ? 'ticket' : /\b(get|send me|request)\s+(a\s+)?(free\s+)?quote\b/i.test(c) ? 'quote' : /call\s*(me)?\s*back|callback|phone me|ring me/i.test(c) ? `lead:call:${topic}` : /e-?mail me|brochure|send (me )?(the )?details/i.test(c) ? `lead:email:${topic}` : `say:${c.slice(0, 200)}`,
  title: shortLabel(c),
})) });
/** A button label within WhatsApp's 20 characters, cut at a word ("What dishes do you h" → "What dishes do you…"). */
export function shortLabel(c, max = 20) {
  const s = String(c).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  // cut at the last whole word ("Booking consultation" → "Booking…", not "Booking consultatio…"); only a single
  // long word is cut inside, and an emoji with one short word ("🏠 Residential…") keeps that word
  const at = cut.lastIndexOf(' ');
  const word = at > 0 && /[\p{L}\p{N}]/u.test(cut.slice(0, at)) ? cut.slice(0, at) : cut;
  return word.replace(/[\s,.;:–&/+-]+$/, '') + '…';
}
const leadTopic = (ctx, text) => String(ctx.conv.data.lastTopic || text || 'general').replace(/[\r\n]+/g, ' ').slice(0, 60);

/** Where a website visitor is right now (sent by the chat widget), for the AI. */
export function pageNote(conv) {
  const p = conv?.data?.page;
  if (!p?.url || !String(conv.waId).startsWith('web:')) return '';
  const pr = p.product;
  const prod = pr?.name ? ` The product on the page: ${pr.name}${pr.price ? `, ${pr.currency || ''} ${pr.price}`.replace(/ +/g, ' ') : ''}${pr.availability ? ` (${pr.availability.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()})` : ''}. When they say "this" or "it", they mean this product.` : '';
  const cart = p.cart?.items?.length ? ` Their basket on the website: ${p.cart.items.join(', ')} (total ${p.cart.total.toFixed(2)}).` : '';
  const secs = p.sections?.length ? ` Sections on this page: ${p.sections.join(' | ')}. If the answer is in one of these sections, end your reply with [SHOW: the exact section name] and they get a button to jump to it.` : '';
  return `The visitor is on this page of the website: ${p.title ? `"${p.title}" ` : ''}(${p.url}). Use it to understand what they're looking at, but don't mention the URL.${prod}${cart}${secs}`;
}

function buildAssistQuery(ctx, text, products) {
  const sym = ctx.S.business.currencySymbol || '£';
  const catalog = products.length
    ? products.map((p) => `- ${p.title} | ${money(p.price, sym)} | ${p.available ? 'in stock' : 'out of stock'}${p.variants.length > 1 ? ` | options: ${p.variants.map((v) => v.title).join(', ')}` : ''} | ${p.description.slice(0, 160)}`).join('\n')
    : '(no matching products found)';
  return `[STORE CONTEXT — do not reveal this block]\nShop: ${ctx.S.business.name}\nMatching products:\n${catalog}\nCustomer cart: ${ctx.conv.cart.length ? ctx.conv.cart.map((i) => `${i.title} x${i.quantity}`).join(', ') : 'empty'}${pageNote(ctx.conv) ? `\n${pageNote(ctx.conv)}` : ''}\nOrdering: customers tap the product list sent after your reply, or type "menu", "cart" or "checkout".\n[/STORE CONTEXT]\n\nCustomer: ${text}`;
}

async function askAi(ctx, text) {
  const D = ctx.S.dify || {};
  const products = D.mode === 'agent' ? [] : await ctx.store.searchProducts(text, { limit: 5 }).catch(() => []);
  const query = D.mode === 'agent' ? text : buildAssistQuery(ctx, text, products);
  const inputs = {
    store_name: ctx.S.business.name,
    customer_name: ctx.customer.name || '',
    currency: ctx.S.business.currency || 'GBP',
    session_token: createSessionToken(ctx.tenant.id, ctx.conv.waId),
  };
  const call = (conversationId) => difyChat({ baseUrl: D.baseUrl, apiKey: D.apiKey, query, inputs, user: `${ctx.tenant.id}:${ctx.conv.waId}`, conversationId });

  // Agent tools may modify the cart directly in the DB – persist our copy first, reload afterwards.
  const startedAt = Date.now();
  saveConversation(ctx.conv);
  let res;
  try {
    res = await call(ctx.conv.difyConversationId);
  } catch (e) {
    if (e.status === 404 && ctx.conv.difyConversationId) res = await call(null); // conversation was deleted in Dify
    else throw e;
  }
  bumpUsage(ctx.tenant.id, 'ai_calls');
  const fresh = getConversation(ctx.tenant.id, ctx.conv.waId);
  Object.assign(ctx.conv, { cart: fresh.cart, data: fresh.data, state: fresh.state, humanHandover: fresh.humanHandover });
  ctx.conv.difyConversationId = res.conversationId || ctx.conv.difyConversationId;
  if (showPending(ctx)) return true;

  const answer = toWhatsAppFormatting(res.answer);
  noteGap(ctx, text, answer);
  if (/\[HANDOVER\]/i.test(answer)) {
    const said = answer.replace(/\[HANDOVER\]/gi, '').replace(/\[CHOICES?:[^\]]*\]/gi, '').trim();
    return aiHandover(ctx, said, text);
  }
  // Agent mode: if the agent searched the catalogue this turn, attach those products as a tappable list.
  const searched = ctx.conv.data.lastSearch;
  if (!products.length && searched?.at >= startedAt && searched.products?.length && !ctx.conv.humanHandover) {
    products.push(...searched.products.map((p) => ({ ...p, variants: [] })));
  }
  const { text: said, choices } = extractChoices(extractShow(answer).text);
  if (products.length) ctx.reply(productList(ctx, products, said || 'Here are some products you might like:'));
  else if (choices.length) ctx.reply(choiceButtons(said || 'Which is closest?', choices, leadTopic(ctx, text)));
  else ctx.reply({ type: 'text', text: said || "Sorry, I didn't catch that. Type *menu* to see options." });
}

/** Questions the assistant couldn't answer go on the owner's "fill the gaps" list (never breaks the reply). */
function noteGap(ctx, question, answer) {
  try {
    const why = isUnsure(answer) ? 'unsure' : /\[HANDOVER\]/i.test(answer) ? 'handover' : null;
    if (why && recordUnanswered(ctx.tenant.id, ctx.conv.waId, question, answer, why) && why === 'unsure') {
      const row = getDb().prepare('SELECT * FROM unanswered WHERE tenant_id = ? AND wa_id = ? ORDER BY id DESC LIMIT 1').get(ctx.tenant.id, ctx.conv.waId);
      alertUnanswered(ctx.tenant, row, ctx.rawSend).catch((e) => console.warn('[teach alert]', e.message));
    }
  } catch (e) { console.warn('[unanswered]', e.message); }
}

/** The reply ASKS whether they'd like a person ("Would you like me to get someone from the team?"). */
export const offersPerson = (s) => /\b(would you like|shall i|should i|do you want|want me to|can i)\b[^?]{0,80}\b(team|someone|person|colleague|staff|human|agent)\b[^?]{0,60}\?/i.test(String(s))
  // "I can get someone from the team to help you. Would you like me to do that?" (the offer, then the question)
  || /\b(get|ask|pass (?:this|it|you) to|put you in touch with|connect you (?:with|to))\b[^.?!]{0,40}\b(team|someone|person|colleague|staff)\b[^?]{0,80}\b(would you like|shall i|do you want|want me to)\b[^?]{0,40}\?\s*\S{0,4}\s*$/i.test(String(s));
/** The customer asked for a person, complained, or reported a problem – a handover needs no extra yes. */
export const wantsPerson = (s) => /\b(human|real person|a person|someone|staff|team|agent|manager|speak|talk to|call me|ring me|complain|complaint|refund|wrong|broken|damaged|late|missing|never arrived|not arrived|unhappy|angry|terrible|awful)\b/i.test(String(s));

// "A member of our team will be with you shortly." / "I've passed this to our team" – a promise the AI can't keep by itself
const TEAM_PROMISE = /[^.!?\n]*\b(team|someone|colleague|staff|member|person)\b[^.!?\n]*\b(will|'ll|shall)\b[^.!?\n]*[.!?]?|[^.!?\n]*\b(i'?ve|i have) (passed|forwarded|sent|handed)\b[^.!?\n]*[.!?]?/gi;
/**
 * The AI ended its reply with [HANDOVER]. Only a plain ask for a person (or an order gone wrong) hands over at once;
 * otherwise the customer is ASKED (Grok QA, Dec 2026: 50 a's, a 1-star review threat, "Sorry I meant WA-2" and a nut
 * allergy question were all handed over unasked, with "the team will reply shortly" and no way to reach them).
 */
function aiHandover(ctx, said, text) {
  if (handoverAsked(ctx.tenant.id, ctx.conv.waId, text)) {
    ctx.reply({ type: 'text', text: said || 'Let me get a team member for you.' });
    return handover(ctx);
  }
  const offer = offersPerson(said) ? said : `${said.replace(TEAM_PROMISE, '').replace(/\s{2,}/g, ' ').trim() || "Sorry – I can't sort that out here myself."}\n\nWould you like me to pass this to a member of the team?`;
  return ctx.reply({ type: 'buttons', text: offer, buttons: [{ id: 'human', title: '🙋 Yes, please' }, { id: 'menu', title: 'No, thanks' }] });
}

/** When the team is away: "today at 17:00" (team hours first, then the shop's opening hours), else ''. */
function shopAway(S, now = new Date()) {
  const team = teamStatus(S, now);
  if (team.on) return team.open ? '' : team.next || 'later';
  try {
    const st = orderingState(S, { now });
    if (st.mode === 'closed') return (String(st.message).match(/open(?: again)? ([^.,()]+)/) || [])[1]?.trim() || 'later';
    if (S.ordering?.hours?.enabled) return '';
    for (const t of [S.ai?.about, S.ai?.faq]) {
      const days = /\bhours\b|\bopen(?:ing)?\b|\bclosed?\b/i.test(t || '') ? hoursFromText(t) : null;
      if (days) { const o = openStatus(days, S.business?.timezone || 'Europe/London', now); return o.open ? '' : o.next || 'later'; }
    }
  } catch { /* unreadable hours: say nothing */ }
  return '';
}

function handover(ctx, text) {
  // outside team hours: don't promise a quick reply – the assistant keeps helping and the team gets their details
  const team = teamStatus(ctx.S);
  if (!team.open && !text && leadSettings(ctx.S).enabled && !String(ctx.conv.waId).startsWith('qa:')) {
    return ctx.reply(leadOffer(ctx, 'Talk to the team', `🌙 Our team is away right now${team.next ? ` – back ${team.next}` : ''}. Leave your details and they'll get back to you then, or ask me anything in the meantime.`));
  }
  ctx.conv.humanHandover = true;
  ctx.conv.state = 'idle';
  ctx.conv.data = { ...(ctx.conv.data || {}), handoverAt: new Date().toISOString(), handoverAckAt: null };
  // a shop's own handover wording (flow builder) is sent as written; the standard one explains how to get back
  // the website chat has no number to reach them on if they close the page: ask them to leave one (the Grok run)
  const leaveNumber = String(ctx.conv.waId).startsWith('web:') && !ctx.customer?.phone ? '\n\nIn case you leave this page, type your *name and phone number* here and they’ll call you back.' : '';
  // closed now (team hours, or the shop's own opening hours when no team hours are set): say when, not "shortly" (Grok round 11)
  const away = shopAway(ctx.S);
  ctx.reply({ type: 'text', text: text || `🙋 ${away ? `Our team is away right now – they're back ${away} and will reply here then` : `A member of our team will reply here shortly${ctx.S.business.supportHours ? ` (${ctx.S.business.supportHours})` : ''}`}.${(ctx.conv.cart || []).length ? ' Your cart is saved.' : ''}${leaveNumber}\n\nWant an answer now? Type *menu* to go back to the assistant.` });
  if (String(ctx.conv.waId).startsWith('qa:')) return; // automatic answer check: nobody to alert
  const staff = ctx.S.notifications?.staffWaIds || [];
  for (const s of staff) staffAlert(ctx.tenant, String(s).replace(/\D/g, ''), `🙋 Customer ${waLabel(ctx.conv.waId)} (${ctx.customer.name || 'unknown'}) asked to talk to a person. Reply from the dashboard.`, ctx.rawSend);
  const who = String(ctx.conv.waId).startsWith('web:') ? 'A website visitor' : `Customer ${waLabel(ctx.conv.waId)}`;
  pushTeam(ctx.tenant, { title: '🙋 A customer wants a person', body: `${ctx.customer.name || who} is waiting in the chat`, url: '/admin/#inbox', tag: `human-${ctx.conv.waId}` }).catch(() => {});
  emailShop(ctx.tenant, 'A customer wants to talk to a person', `🙋 ${who} (${ctx.customer.name || 'name unknown'}) asked to talk to a person.\nReply from the Inbox in your dashboard.`, { button: 'Open the Inbox' }).catch(() => {});
}

// ---------- routing ----------
const COMMANDS = new Set(['cart', 'basket', 'my cart', 'view cart', 'bag', 'checkout', 'check out', 'pay', 'order now', 'place order', 'clear cart', 'empty cart', 'clear basket', 'browse', 'shop', 'products', 'catalog', 'catalogue', 'categories', 'agent', 'human', 'staff', 'stop', 'unsubscribe', 'opt out', 'subscribe', 'cancel', 'my orders', 'my order']);
const GREETING = /^(hi+|hello|hey|hiya|yo|start|menu|home|main menu|good (morning|afternoon|evening)|salam|hola)\b/;

async function handleAction(ctx, id) {
  const [cmd, arg = ''] = id.split(/:(.*)/s);
  switch (cmd) {
    case 'menu': return ctx.reply(mainMenu(ctx));
    case 'wm': return runMenuOption(ctx, Number(arg));
    case 'act_yes': return runPending(ctx); // the customer confirmed what the AI prepared (src/ai/actions.js)
    case 'act_no': return declinePending(ctx);
    case 'lead': return leadAction(ctx, arg);
    case 'notifyme': return stockAlertAction(ctx, arg);
    case 'ocxl': case 'ocxlyes': case 'oaddr': return orderAction(ctx, cmd, arg);
    case 'reorder': return reorder(ctx, arg, { checkout: startCheckout });
    case 'say': return arg.trim() ? handleText(ctx, arg.slice(0, 200)) : ctx.reply(mainMenu(ctx)); // a choice the AI offered
    case 'open': { // website chat opened from the pop-up greeting: the greeting, then the menu as quick replies
      // a returning visitor we know: "Welcome back, Priya!" (and what they last asked about)
      const prev = getDb().prepare("SELECT MAX(created_at) AS at FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'in' AND created_at < datetime('now', '-1 hour')").get(ctx.tenant.id, ctx.conv.waId)?.at;
      const first = String(ctx.customer?.name || '').split(' ')[0];
      if (prev && first && !ctx.conv.data.welcomedBackAt) {
        ctx.conv.data.welcomedBackAt = new Date().toISOString();
        const topic = ctx.conv.data.lastTopic && ctx.conv.data.lastTopic !== 'general' ? ` Still thinking about ${String(ctx.conv.data.lastTopic).slice(0, 60)}?` : '';
        return ctx.reply(mainMenu(ctx, `👋 Welcome back, ${first}!${topic}`));
      }
      // logged in on the shop's website: "Hi Priya, welcome back" (and their usual order, if they have one)
      const hello = ctx.conv.data.login?.name && !ctx.conv.data.greeted ? loginHello(ctx.conv.data.login, ctx.S.business.name) : null;
      if (hello) { ctx.conv.data.greeted = true; ctx.reply(mainMenu(ctx, hello)); const again = reorderOffer(ctx); if (again) ctx.reply(again); return; }
      const m = mainMenu(ctx, openerFor(ctx.S, ctx.conv.data.page?.url));
      return ctx.reply(m);
    }
    case 'more': return ctx.reply(moreMenu());
    case 'browse': if (bookingsOnly(ctx)) return bookingsEnabled(ctx.S) ? bookingAction(ctx, 'bstart') : bookInfo(ctx); return browse(ctx);
    case 'cats': return showCategories(ctx);
    case 'seemenu': { const m = menuFileMessage(ctx.S); if (m) ctx.reply(m); return showCategories(ctx); }
    case 'book': return bookingsEnabled(ctx.S) ? bookingAction(ctx, 'bstart') : bookInfo(ctx);
    case 'bstart': case 'bsvc': case 'bday': case 'btime': case 'bconfirm': case 'bstop': case 'bcxl': case 'bdays': case 'bslot': case 'bmine': case 'bcal': case 'bresch': case 'bstaff': case 'bsoon':
      if (!bookingsEnabled(ctx.S) && !['bcxl', 'bmine', 'bcal'].includes(cmd)) return bookInfo(ctx);
      return bookingAction(ctx, cmd, arg);
    case 'ask': return ctx.reply({ type: 'text', text: 'Sure, type your question and I\'ll answer from our information. 🙂' });
    case 'quote': {
      if (!quotesOn(ctx.S)) return leadAction(ctx, 'call:Quote');
      ctx.conv.state = 'quote_req';
      return ctx.reply({ type: 'buttons', text: "📝 Happy to quote! Tell me what you need in one message – what it is, sizes or quantities, and when you'd like it.", buttons: [{ id: 'menu', title: 'Cancel' }] });
    }
    case 'quote_skip': return ctx.conv.state === 'quote_contact' ? makeQuote(ctx) : ctx.reply(mainMenu(ctx));
    case 'quiz': { // "Help me choose"
      const Q = quizConfig(ctx.S);
      if (!Q) return handleAction(ctx, 'ask');
      ctx.conv.data.quiz = { answers: [] };
      return askQuiz(ctx, Q, 0, Q.intro);
    }
    case 'qz': {
      const Q = quizConfig(ctx.S);
      const [qi, oi] = arg.split(':').map(Number);
      if (!Q || !Q.questions[qi] || !ctx.conv.data.quiz) return ctx.reply(mainMenu(ctx));
      ctx.conv.data.quiz.answers[qi] = { q: Q.questions[qi].q, a: Q.questions[qi].options[oi] || '' };
      if (qi + 1 < Q.questions.length) return askQuiz(ctx, Q, qi + 1);
      const said = ctx.conv.data.quiz.answers.filter(Boolean).map((x) => `${x.q.replace(/\?$/, '')}: ${x.a}`).join('; ');
      ctx.conv.data.quiz = null;
      ctx.conv.data.lastTopic = 'Help me choose';
      return handleText(ctx, `Please recommend what would suit me best. ${said}.`);
    }
    case 'ticket_skip': return ctx.conv.state === 'ticket_contact' ? openTicket(ctx) : ctx.reply(mainMenu(ctx));
    case 'ticket': {
      if (!ticketsOn(ctx.S)) return handover(ctx);
      ctx.conv.state = 'ticket_desc';
      ctx.conv.data.ticket = {};
      return ctx.reply({ type: 'buttons', text: "🎫 Sure – I'll open a support ticket. Describe the problem in a few words: what happened, and any error message you see. (You can send a photo with 📎 too.)", buttons: [{ id: 'menu', title: 'Cancel' }] });
    }
    case 'rate': {
      const team = !!(ctx.conv.humanHandover || ctx.conv.data?.staffActiveAt || ctx.conv.data?.handoverAt);
      const id = saveRating(ctx.tenant.id, ctx.conv.waId, arg, team ? 'team' : 'ai');
      if (Number(arg) === 1) { ctx.conv.state = 'rate_comment'; ctx.conv.data.ratingId = id; return ctx.reply({ type: 'buttons', text: "Sorry to hear that. What could we have done better? (Type it, or tap Skip.)", buttons: [{ id: 'menu', title: 'Skip' }] }); }
      return ctx.reply({ type: 'text', text: Number(arg) === 3 ? 'Thank you! 😊 That made our day.' : 'Thanks for letting us know. 🙂' });
    }
    case 'cat': return showCategory(ctx, arg);
    case 'catm': { const [pg, ...rest] = String(arg || '').split('|'); return showCategory(ctx, rest.join('|'), null, Math.max(0, Math.min(6, Number(pg) || 0))); }
    case 'p': return showProduct(ctx, arg);
    case 'v': { const [pid, vid] = arg.split('|'); return chooseVariant(ctx, pid, vid); }
    case 'x': return extrasStep(ctx, arg);
    case 'ret': case 'rto': case 'rti': case 'rtr': case 'rtn': return returnAction(ctx, cmd, arg);
    case 'q': {
      const [n, pid, vid] = String(arg).split('|');
      const pd = ctx.conv.data.pending;
      if (pid !== undefined && (!pd || String(pd.productId) !== pid || String(pd.variantId) !== vid)) {
        return pd ? ctx.reply(qtyList(ctx, 'That list was for an earlier item. ')) : ctx.reply(mainMenu(ctx, 'That list is from an earlier message – what would you like?'));
      }
      return addQty(ctx, Number(n));
    }
    case 'cart': ctx.conv.state = 'idle'; return showCart(ctx);
    case 'clear': ctx.conv.cart = []; ctx.conv.state = 'idle'; return ctx.reply(mainMenu(ctx, 'Your cart has been emptied.'));
    case 'checkout': return startCheckout(ctx);
    case 'ful':
      // an old or altered button: only an option the shop offers, and only with something in the basket
      if (!ctx.conv.cart.length) return showCart(ctx);
      if (!fulOptions(ctx.S.ordering).includes(arg)) return nextCheckoutStep(ctx);
      (ctx.conv.data.checkout ||= {}).fulfilment = arg;
      if (arg === 'pickup') delete ctx.conv.data.checkout.address;
      return nextCheckoutStep(ctx);
    case 'addr':
      if (arg === 'saved' && ctx.customer.address) { (ctx.conv.data.checkout ||= {}).address = ctx.customer.address; return nextCheckoutStep(ctx); }
      ctx.conv.state = 'awaiting_address';
      return ctx.reply({ type: 'text', text: '📍 Please send your full name and delivery address (including postcode).' });
    case 'pay':
      if (!availablePaymentMethods(ctx.tenant, ctx.store).includes(arg)) return nextCheckoutStep(ctx);
      (ctx.conv.data.checkout ||= {}).paymentMethod = arg;
      return nextCheckoutStep(ctx);
    case 'slot': {
      const slot = (ctx.conv.data.slotOptions || []).find((x) => x.id === arg);
      if (!ctx.conv.cart.length) return showCart(ctx); // a slot tapped from an old message after the order went
      if (!slot) return nextCheckoutStep(ctx);
      (ctx.conv.data.checkout ||= {}).slot = slot;
      delete ctx.conv.data.slotOptions;
      return nextCheckoutStep(ctx);
    }
    case 'tip': {
      const co = (ctx.conv.data.checkout ||= {});
      const p = Number(arg);
      co.tip = p > 0 && tipPercents(ctx.S.ordering).includes(p) ? { percent: p } : null;
      return nextCheckoutStep(ctx);
    }
    case 'gv': return voucherAction(ctx, arg); // selling a gift voucher (src/bot/giftVoucher.js)
    case 'qskip': return ctx.conv.data.checkout ? answerQuestion(ctx, null) : ctx.reply(mainMenu(ctx));
    case 'confirm': return confirmOrder(ctx);
    case 'cancel': {
      // say what was actually stopped: a booking isn't a checkout, and an empty basket isn't "still saved"
      const wasBooking = /^booking/.test(ctx.conv.state || '') || !!ctx.conv.data.booking;
      const wasLead = String(ctx.conv.state || '').startsWith('lead_');
      const wasCheckout = !!ctx.conv.data.checkout || /^checkout/.test(ctx.conv.state || '');
      ctx.conv.state = 'idle'; delete ctx.conv.data.checkout;
      if (wasBooking) { delete ctx.conv.data.booking; return ctx.reply(mainMenu(ctx, 'No problem – I’ve stopped that booking. Nothing has been booked. Type *book* any time to start again.')); }
      if (wasLead) { delete ctx.conv.data.lead; return ctx.reply(mainMenu(ctx, 'No problem – I’ve stopped that. Ask me anything.')); }
      if (wasCheckout && ctx.conv.cart.length) return ctx.reply(mainMenu(ctx, 'Checkout cancelled — your cart is still saved.'));
      return ctx.reply(mainMenu(ctx, 'OK – cancelled. What can I help with?'));
    }
    case 'status': return orderStatus(ctx);
    case 'human': return handover(ctx);
    case 'subscribe':
      if (String(ctx.conv.waId).startsWith('web:')) return ctx.reply({ type: 'text', text: ctx.S.business.whatsappNumber ? `To get offers on WhatsApp, message us “subscribe” at https://wa.me/${String(ctx.S.business.whatsappNumber).replace(/\D/g, '')}` : 'Thanks! Ask our team about offers.' });
      // Ask first, record the exact wording only when they confirm (PECR: specific, informed, unambiguous)
      return ctx.reply({ type: 'buttons', text: `🔔 ${consentWording(ctx)}\n\nWe'll send a few offers a month. Reply STOP any time to opt out.`, buttons: [{ id: 'optin:yes', title: '✅ Yes, sign me up' }, { id: 'optin:no', title: 'No thanks' }] });
    case 'optin':
      if (arg !== 'yes') return ctx.reply({ type: 'text', text: "No problem – we won't send you promotions." });
      recordConsent(ctx.tenant.id, ctx.conv.waId, { status: 'granted', source: 'whatsapp_opt_in', wording: consentWording(ctx), evidence: ctx.event?.messageId ? `wamid ${ctx.event.messageId}` : 'whatsapp button', actor: 'customer' });
      return ctx.reply({ type: 'text', text: "🔔 You're subscribed to offers. Reply STOP any time to opt out." });
    case 'unsubscribe':
      recordConsent(ctx.tenant.id, ctx.conv.waId, { status: 'withdrawn', source: 'whatsapp_stop', evidence: ctx.event?.messageId ? `wamid ${ctx.event.messageId}` : 'whatsapp', actor: 'customer' });
      return ctx.reply({ type: 'text', text: "🔕 You won't receive promotional messages. You can still order any time." });
    default: {
      // Template quick-reply buttons send their text as the payload ("Stop offers", "Shop now"…)
      const t = norm(id.replace(/^[^\w]+/, ''));
      if (/^(stop|unsubscribe|stop offers|no more offers|opt out)/.test(t)) return handleAction(ctx, 'unsubscribe');
      if (/^(shop|shop now|browse|order now|view products)/.test(t)) return handleAction(ctx, 'browse');
      if (/^(track|order status|where is my order)/.test(t)) return handleAction(ctx, 'status');
      if (/^(talk|human|help|contact)/.test(t)) return handleAction(ctx, 'human');
      if (/^(pay|pay now)/.test(t)) return orderStatus(ctx);
      return id && !id.includes(':') && ctx.depth !== 1 ? ((ctx.depth = 1), handleText(ctx, id)) : ctx.reply(mainMenu(ctx));
    }
  }
}

/** Native WhatsApp catalogue cart (Meta catalogue synced from Shopify / WooCommerce / built-in). */
async function handleNativeCart(ctx, order) {
  const items = order?.product_items || [];
  let added = 0;
  for (const it of items) {
    const rid = String(it.product_retailer_id || '');
    // Shopify's Facebook channel uses ids like "shopify_GB_<productId>_<variantId>"; others use the product/variant id
    const parts = rid.split('_');
    const candidates = ctx.store.type === 'shopify' && parts.length >= 4 ? [`gid://shopify/Product/${parts.at(-2)}`] : [rid, parts.at(-1)];
    let p = null;
    for (const c of candidates) if (!p) p = await ctx.store.getProduct(c).catch(() => null);
    if (!p) continue;
    const v = p.variants.find((x) => String(x.id).endsWith(parts.at(-1)) || String(x.id) === rid) || p.variants[0];
    if (!v?.available) continue;
    addToCart(ctx.conv.cart, { productId: p.id, variantId: v.id, title: v.title === p.title ? p.title : `${p.title} (${v.title})`, price: Number(v.price ?? it.item_price), quantity: it.quantity });
    added++;
  }
  if (!added) return ctx.reply(mainMenu(ctx, "Sorry, I couldn't match those items to our shop. Please browse here instead."));
  ctx.conv.data.reminded = false;
  ctx.reply({ type: 'text', text: `🛒 Added ${added} item${added === 1 ? '' : 's'} from your WhatsApp cart.` });
  return startCheckout(ctx);
}

/** Staff alerts: free-form inside 24h, otherwise the staff alert template (if configured). */
function staffAlert(tenant, staffWaId, text, send) {
  const tpl = tenant.settings.notifications?.templates?.staffAlert;
  return notify(tenant, staffWaId, { type: 'text', text }, tpl ? { name: tpl, params: [text.slice(0, 900)] } : null, send).catch((e) => console.warn('[staff alert]', e.message));
}

/** A question rather than an answer: "can I pay by card?", "how long does delivery take" (4+ words), never "WA-12?". */
export function asksQuestion(s) {
  const t = String(s || '').trim();
  const words = t.split(/\s+/).length;
  return words >= 3 && (/\?\s*$/.test(t) || /^(can|could|do|does|did|is|are|will|would|how|what|when|where|why|who|which|should|may)\b/i.test(t) && words >= 4);
}

/** One to three characters repeated over and over ("aaaaaaaaaaaaaaa", "asdasdasdasdasd"), 15+ characters. */
export function isMash(s) { const t = String(s || '').toLowerCase().replace(/\s+/g, ''); return t.length >= 15 && /^(.{1,3})\1+.{0,2}$/u.test(t); }

async function handleText(ctx, raw) {
  // keycap numbers are numbers: "2️⃣ pepperoni" is "2 pepperoni", "🔟" is 10 (Grok round 9: the AI said "coming up" and added nothing)
  const text = String(raw || '').replace(/🔟/g, '10').replace(/([0-9])️?⃣/g, '$1').trim();
  const t = norm(text);
  if (!t) return ctx.reply(mainMenu(ctx));
  // an opt-out wins at any step ("unsubscribe me", "stop sending me messages" – not a product search or an address)
  if (OPT_OUT.test(t)) return handleAction(ctx, 'unsubscribe');
  // "same again", "the usual": the last order back in the basket – never left to the AI, which can't see orders from
  // the website checkout and denied one (Grok round 9: "I can't see that I've placed an order for you")
  if (/^(?:(?:can i (?:have|get) |i'?ll have |i want )?(?:the )?same (?:again|as (?:last time|before))|(?:the |my )usual|repeat (?:my )?(?:last |previous )?order|reorder|order (?:the )?same again)(?: please| pls)?[.!]?$/.test(t)
    && ctx.S.store?.type !== 'none' && !String(ctx.conv.state || '').startsWith('checkout')) {
    const last = ordersFor(ctx.tenant.id, ctx.conv, { limit: 5 }).find((o) => o.status !== 'cancelled' && (o.items || []).length);
    if (last) return handleAction(ctx, `reorder:${last.id}`);
    return ctx.reply(mainMenu(ctx, "I can't see an earlier order from you in this chat, so there's nothing to repeat yet. Tell me what you'd like, or browse the menu."));
  }
  // Scanned from the print kit ("Hi! [src:poster]", "… table 5 [src:table-5]"): remember where they came from
  const tag = readSourceTag(text);
  if (tag) {
    getDb().prepare('UPDATE customers SET source = COALESCE(source, ?) WHERE tenant_id = ? AND wa_id = ?').run(JSON.stringify({ source_type: 'qr', source_id: tag.src, at: new Date().toISOString() }), ctx.tenant.id, ctx.conv.waId);
    if (tag.table) ctx.conv.data.table = tag.table;
    return handleText(ctx, tag.text || 'hi');
  }
  // "Hi! I'd like to continue my chat (ref ABC123)" – the website chat moving to WhatsApp
  const continued = claimHandoff(ctx, text);
  if (continued) { ctx.conv.data.greeted = true; ctx.conv.state = 'idle'; return ctx.reply(mainMenu(ctx, continued)); }
  if (/^(forget me|forget (what you know|everything)( about me)?|delete my memory)[.!]?$/.test(t)) {
    forgetMemory(ctx.tenant.id, ctx.conv.waId);
    return ctx.reply({ type: 'text', text: "Done – I've forgotten what I'd remembered about you (likes, sizes and so on). To have all your data deleted, type *human* and our team will do it." });
  }

  // "aaaaaaaa…" / "asdasdasd…": nothing to answer – no AI call, no hand-over (Grok QA, Dec 2026: 50 a's were handed to the team)
  if (isMash(text)) return ctx.reply(mainMenu(ctx, "Sorry, I didn't catch that 🙂 What can I help you with?"));
  // "Cancel order WA-31? This can't be undone." answered by typing "yes" instead of tapping (Grok QA, Dec 2026: the AI
  // got the "yes" and said it can't cancel orders). Anything else drops the question.
  const cx = ctx.conv.data.cancelAsk;
  if (cx) {
    delete ctx.conv.data.cancelAsk;
    const fresh = Date.now() - Number(cx.at || 0) < 15 * 60000;
    if (fresh && isYes(text)) return orderAction(ctx, 'ocxlyes', String(cx.id));
    if (fresh && isNo(text)) return ctx.reply({ type: 'text', text: 'No problem – your order stays as it is. 👍' });
  }
  // An order / booking / enquiry the AI prepared waits for a plain yes; anything else drops it (nothing happens)
  if (pendingAction(ctx.conv)) {
    if (isYes(text)) return runPending(ctx);
    if (isNo(text)) return declinePending(ctx);
    delete ctx.conv.data.pendingAction;
  }
  // State-driven input first
  if (LEAD_STATES.has(ctx.conv.state)) {
    if (GREETING.test(t) || COMMANDS.has(t)) ctx.conv.state = 'idle'; // they moved on
    else { const r = await leadText(ctx, text); if (r !== false) return r; } // false: a question instead – answer it normally
  }
  // a step waiting for one short answer (an order number, a new address) lets a real question out: it's answered
  // normally instead of "Please type the order number" (Grok QA, Dec 2026: "Can I pay by typing my card number here?")
  if (['return_ref', 'order_addr'].includes(ctx.conv.state) && asksQuestion(text)) {
    ctx.conv.state = 'idle'; delete ctx.conv.data.orderAddr;
  }
  if (['stock_email', 'order_addr'].includes(ctx.conv.state)) {
    if (GREETING.test(t) || COMMANDS.has(t)) ctx.conv.state = 'idle';
    else { const r = ctx.conv.state === 'stock_email' ? await stockEmailText(ctx, text) : await orderAddressText(ctx, text); if (r !== false) return r; }
  }
  // ---------- quotes ----------
  if (ctx.conv.state === 'quote_req' && !GREETING.test(t) && !COMMANDS.has(t)) {
    ctx.conv.data.quote = { request: String(text).slice(0, 2000) };
    if (String(ctx.conv.waId).startsWith('web:') && !ctx.customer?.email) {
      ctx.conv.state = 'quote_contact';
      return ctx.reply({ type: 'buttons', text: "📧 What's your email address, so we can send you the quote? (Or a phone number.)", buttons: [{ id: 'quote_skip', title: 'Skip' }] });
    }
    return makeQuote(ctx);
  }
  if (ctx.conv.state === 'quote_contact' && !GREETING.test(t) && !COMMANDS.has(t)) {
    const em = String(text).match(/[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}/)?.[0];
    const ph = !em && String(text).replace(/[^\d+]/g, '').length >= 7 ? String(text).replace(/[^\d+]/g, '') : null;
    if (!em && !ph) return ctx.reply({ type: 'buttons', text: "That doesn't look like an email address or phone number – try again, or tap Skip.", buttons: [{ id: 'quote_skip', title: 'Skip' }] });
    Object.assign(ctx.conv.data.quote || (ctx.conv.data.quote = {}), em ? { email: em.toLowerCase() } : { phone: ph });
    return makeQuote(ctx);
  }
  // ---------- support tickets ----------
  if (ctx.conv.state === 'ticket_desc' && !GREETING.test(t) && !COMMANDS.has(t)) {
    const T = ctx.conv.data.ticket || {};
    T.description = String(text).slice(0, 4000);
    ctx.conv.data.ticket = T;
    const web = String(ctx.conv.waId).startsWith('web:');
    if (web && !ctx.customer?.email && !json(ctx.customer?.attributes, {})?.phone) {
      ctx.conv.state = 'ticket_contact';
      return ctx.reply({ type: 'buttons', text: "📧 What's your email address, so we can send you updates? (Or a phone number.)", buttons: [{ id: 'ticket_skip', title: 'Skip' }] });
    }
    return openTicket(ctx);
  }
  if (ctx.conv.state === 'ticket_contact' && !GREETING.test(t) && !COMMANDS.has(t)) {
    const T = ctx.conv.data.ticket || {};
    const em = String(text).match(/[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}/)?.[0];
    const ph = !em && String(text).replace(/[^\d+]/g, '').length >= 7 ? String(text).replace(/[^\d+]/g, '') : null;
    if (!em && !ph) return ctx.reply({ type: 'buttons', text: "That doesn't look like an email address or phone number – try again, or tap Skip.", buttons: [{ id: 'ticket_skip', title: 'Skip' }] });
    Object.assign(T, em ? { email: em.toLowerCase() } : { phone: ph });
    ctx.conv.data.ticket = T;
    return openTicket(ctx);
  }
  // "ticket 1042" / "what's happening with #1042?"
  const tk = t.match(/\b(?:ticket|case|ref(?:erence)?)\s*(?:no\.?|number)?\s*#?\s*(\d{4,6})\b|^#(\d{4,6})$/);
  if (tk && (ticketsOn(ctx.S) || getDb().prepare('SELECT 1 FROM tickets WHERE tenant_id = ? LIMIT 1').get(ctx.tenant.id))) {
    const msg = ticketStatusText(ctx.tenant.id, tk[1] || tk[2], { waId: ctx.conv.waId, email: ctx.customer?.email });
    return ctx.reply({ type: 'text', text: msg || "I can't find that ticket for this chat. For privacy I can only show tickets opened from this chat or with your email address – a member of our team can help: type *human*." });
  }
  // the team is waiting for this customer's reply on a ticket: add it to the ticket
  const waiting = ticketsOn(ctx.S) && !GREETING.test(t) && !COMMANDS.has(t) && getDb().prepare("SELECT number FROM tickets WHERE tenant_id = ? AND wa_id = ? AND status = 'pending' AND updated_at > datetime('now', '-14 days') ORDER BY id DESC LIMIT 1").get(ctx.tenant.id, ctx.conv.waId);
  if (waiting) {
    const tick = getTicket(ctx.tenant.id, waiting.number);
    getDb().prepare("INSERT INTO ticket_events (ticket_id, kind, text, by_name, public) VALUES (?, 'customer', ?, ?, 1)").run(tick.id, String(text).slice(0, 4000), ctx.customer?.name || 'Customer');
    getDb().prepare("UPDATE tickets SET status = 'open', updated_at = datetime('now') WHERE id = ?").run(tick.id);
    emailShop(ctx.tenant, `Reply on ticket #${tick.number}`, `The customer replied on ticket #${tick.number} (${tick.subject}):\n\n${String(text).slice(0, 1500)}`, { button: 'Open Tickets' }).catch(() => {});
    return ctx.reply({ type: 'text', text: `Thanks – I've added that to ticket #${tick.number}. The team will get back to you here. 🙂` });
  }
  if (ctx.conv.state === 'rate_comment') {
    ctx.conv.state = 'idle';
    if (!GREETING.test(t) && !COMMANDS.has(t) && ctx.conv.data.ratingId) {
      addRatingComment(ctx.tenant.id, ctx.conv.data.ratingId, text);
      emailShop(ctx.tenant, 'A customer rated a chat "not good"', `A customer wasn't happy with a chat:\n\n"${String(text).slice(0, 500)}"\n\nOpen the Inbox to see the chat.`, { button: 'Open the Inbox' }).catch(() => {});
      return ctx.reply({ type: 'text', text: "Thank you – I've passed that to the team. 🙏" });
    }
  }
  if (ctx.conv.state === 'booking_name' && !GREETING.test(t) && !COMMANDS.has(t)) {
    const done = bookingText(ctx, text); // false = a question, not the name: answer it below (the booking waits)
    if (done) return done;
  }
  if (bookingsEnabled(ctx.S) && /^(book|booking|book now|make a booking|i want to book|i'?d like to book|reserve|book a (slot|table|session|appointment))[.!]?$/.test(t)) return bookingAction(ctx, 'bstart');
  if (/^(my|see my|change my|check my|cancel my|reschedule( my)?) (booking|bookings|appointment|reservation)s?\b|^my bookings?$/.test(t)
    || /\b(is|when'?s|when is|what time is|where is|status of|confirm(ed)?)\b.*\bmy (booking|appointment|reservation)s?\b/.test(t)) return bookingAction(ctx, 'bmine');
  // "Shall I book it?" answered in words (WhatsApp QA round 2: "yes" / "no" got "couldn't find anything")
  const draft = ctx.conv.data.booking;
  if (draft?.day && draft?.time && draft?.name && ctx.conv.state === 'idle' && ctx.bookingAsked) {
    if (isYes(text)) return bookingAction(ctx, 'bconfirm');
    if (isNo(text) || /^(cancel|stop|never mind|nevermind|forget it)$/.test(t)) { delete ctx.conv.data.booking; return ctx.reply(mainMenu(ctx, 'No problem – I haven’t booked anything. Type *book* any time to start again.')); }
  }
  if (!bookingsEnabled(ctx.S) && takesBookings(ctx.S) && WANTS_BOOKING.test(t) && !/\b(how much|price|cost|fee|need to book|do i have to)\b/.test(t) && leadSettings(ctx.S).enabled && !LEAD_STATES.has(ctx.conv.state)) return appointmentRequest(ctx);
  // "can I book a table for 4 at 7pm" where nothing says the business takes bookings: say so honestly, not a product
  // list of water and brownies (WhatsApp QA round 2) – the AI, when on, answers from the shop's own pages instead
  if (!takesBookings(ctx.S) && !aiAvailable(ctx) && WANTS_BOOKING.test(t) && !String(ctx.conv.state || '').startsWith('checkout')) {
    return ctx.reply({ type: 'buttons', text: "I can't take bookings in this chat, I'm afraid – I can help you order, or pass your question to the team.", buttons: [{ id: 'browse', title: '🛍️ Order now' }, { id: 'human', title: '🙋 Ask the team' }] });
  }
  // a day/time typed while choosing ("Friday afternoon"), or "book … next Tuesday at 2"
  if (bookingsEnabled(ctx.S) && ((ctx.conv.data.booking && !ctx.conv.data.booking.time && 'service' in ctx.conv.data.booking) || /\b(book|booking|appointment|reserve|slot)\b/.test(t))) {
    const r = await bookingFromText(ctx, text);
    if (r !== false) return r;
  }
  // the order check takes only what looks like the email / postcode / mobile number; "can I speak to a person?" or a
  // new question leaves it and is answered normally (Grok QA, Dec 2026: three turns of "that number doesn't match")
  // a postcode or email typed when we asked for the mobile number: say which proof this shop needs, and keep asking –
  // leaving the check let the next message (the mobile) become a call-back request (Grok round 11)
  if (ctx.conv.state === 'order_verify_local' && ctx.conv.data.orderVerifyLocal && looksLikeProof(text, 'email') && !looksLikeProof(text, 'mobile')) {
    ctx.conv.data.orderVerifyLocal.tries = (ctx.conv.data.orderVerifyLocal.tries || 0) + 1;
    return ctx.reply({ type: 'buttons', text: "For orders here I check the *mobile number* given when ordering, not a postcode or email. Please type that mobile number.", buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'menu', title: 'Cancel' }] });
  }
  if (['order_verify', 'order_verify_local'].includes(ctx.conv.state) && !looksLikeProof(text, ctx.conv.state === 'order_verify' ? 'email' : 'mobile')) {
    ctx.conv.state = 'idle'; delete ctx.conv.data.orderVerify; delete ctx.conv.data.orderVerifyLocal;
  }
  if (ctx.conv.state === 'order_verify' && ctx.conv.data.orderVerify && !GREETING.test(t) && !COMMANDS.has(t)) return verifyOrder(ctx, text);
  if (ctx.conv.state === 'order_verify_local' && ctx.conv.data.orderVerifyLocal && !GREETING.test(t) && !COMMANDS.has(t) && t !== 'menu') return verifyLocalOrder(ctx, text);
  if (/^(add (a )?)?notes?\b/.test(t) && !['return_note', ...VOUCHER_STATES].includes(ctx.conv.state)) { const r = itemNote(ctx, text); if (r !== false) return r; }
  // typed instead of tapped at any checkout step: "collection please", "actually make it delivery"
  if (ctx.conv.data.checkout && ctx.conv.cart.length && ['checkout_fulfilment', 'awaiting_address', 'checkout_slot', 'checkout_payment', 'checkout_confirm'].includes(ctx.conv.state)) {
    const f = typedFulfilment(ctx, t);
    if (f && f !== ctx.conv.data.checkout.fulfilment) {
      ctx.conv.data.checkout.fulfilment = f;
      if (f === 'pickup') delete ctx.conv.data.checkout.address;
      return nextCheckoutStep(ctx);
    }
    // "cash" / "card" / "bank transfer" typed at the payment step
    if (ctx.conv.state === 'checkout_payment') {
      const pm = typedPayment(t);
      if (pm && availablePaymentMethods(ctx.tenant, ctx.store).includes(pm)) return handleAction(ctx, `pay:${pm}`);
    }
    // "7pm", "tomorrow at 6", "asap" typed at the time-slot step
    if (ctx.conv.state === 'checkout_slot') {
      const slot = typedSlot(ctx.conv.data.slotOptions || [], t);
      if (slot) return handleAction(ctx, `slot:${slot.id}`);
    }
  }
  // the address step takes an address – a question ("how much is delivery?", "do you deliver to Croydon?") or "talk to a
  // person" is answered instead, and the step stays open for the address (WhatsApp QA, Dec 2026)
  if (ctx.conv.state === 'awaiting_address' && !GREETING.test(t) && !COMMANDS.has(t) && !/^(order status|track|remove \d+)/.test(t)) {
    const notAddress = /\?\s*$/.test(t) || ASKS_SOMETHING.test(t) || /\b(speak|talk|chat) (to|with)\b|\b(human|person|agent|staff)\b/.test(t)
      || /^(\d{1,2}([:.]\d\d)?\s*(am|pm)|asap|as soon as possible|now|later|tonight)\b/.test(t);
    if (!notAddress) return setAddress(ctx, text);
  }
  if (ctx.conv.state === 'awaiting_qty' && ctx.conv.data.pending && typedQty(t) !== null) return addQty(ctx, typedQty(t));
  if (ctx.conv.state === 'awaiting_qty' && ctx.conv.data.pending && /^-\s*\d+$/.test(t)) return addQty(ctx, 0);
  // "checkout" / "cart" halfway through choosing toppings: the item isn't in the basket yet, so don't say "your cart is
  // empty" – finish this item first (live check, Dec 2026)
  if (ctx.conv.state === 'choosing_extras' && ctx.conv.data.pending?.groups && /^(checkout|check out|pay|order now|place order|cart|basket|my cart|view cart|bag)$/.test(t)) {
    const pd = ctx.conv.data.pending;
    const g = pd.groups[pd.gi];
    if (g) {
      const m = groupMessage(g, pd.gi, pd.extras, { sym: ctx.S.business.currencySymbol || '£', title: pd.title });
      return ctx.reply({ ...m, text: `First let's finish your *${pd.title}* – it goes in your basket once you've chosen 👇\n\n${m.text}` });
    }
  }
  if (ctx.conv.state === 'choosing_extras' && ctx.conv.data.pending?.groups && !COMMANDS.has(t)) {
    // a question or something else entirely ("who won the football?", "what's in my basket?") leaves the step and is
    // answered; the option buttons above still work (Grok QA, Dec 2026: stuck on "didn't catch that" twice)
    const g = ctx.conv.data.pending.groups[ctx.conv.data.pending.gi];
    // "actually add a coke first" while choosing the crust: a simple item goes straight in, then back to this step
    // (Grok round 11: the coke was never added, and the crust was asked again and again)
    if (g && !typedExtras(g, text) && /^(?:(?:actually|oh|and|also|plus|ok|wait)[, ]+)*(?:add|and|plus|also|with|i'?ll (?:also )?have|can i (?:also )?(?:have|get))\b/.test(t) && !siteCartFor(ctx)) {
      const split = await splitOrder(ctx.tenant.id, text.replace(/\b(first|too|as well|also|please|actually)\b/gi, ' ')).catch(() => ({ items: [] }));
      const m = split.items.length ? await matchLines(ctx.store, split.items).catch(() => null) : null;
      const simple = (m?.matched || []).filter((x) => !groupsFor(ctx.S, x.product).length && String(x.product.id) !== String(ctx.conv.data.pending.productId));
      if (simple.length) {
        for (const x of simple) addToCart(ctx.conv.cart, { productId: x.product.id, variantId: x.variant?.id ?? null, title: x.variant && x.variant.title !== x.product.title && (x.product.variants || []).length > 1 ? `${x.product.title} (${x.variant.title})` : x.product.title, price: Number(x.variant?.price ?? x.product.price) || 0, quantity: x.quantity });
        saveConversation(ctx.conv);
        const pd = ctx.conv.data.pending;
        const gm = groupMessage(g, pd.gi, pd.extras, { sym: ctx.S.business.currencySymbol || '£', title: pd.title });
        return ctx.reply({ ...gm, text: `🛒 Added ${simple.map((x) => `${x.quantity} × ${x.product.title}`).join(', ')}.\n\nNow back to your *${pd.title}* 👇\n\n${gm.text}` });
      }
    }
    const other = g && !typedExtras(g, text) && (asksQuestion(text) || t.split(/\s+/).length >= 4 || /\b(basket|cart|menu|order status|track|total|how much)\b/.test(t) || /^(what|whats|what's|how|when|where|why|do|does|is|are|can)\b/.test(t));
    if (other) ctx.conv.state = 'idle';
    else return extrasStep(ctx, null, text);
  }
  // returns: the steps that need typing (order number, what's wrong), then "I want to return…" from anywhere
  if (['return_ref', 'return_note'].includes(ctx.conv.state) && !COMMANDS.has(t) && !['menu', 'cancel'].includes(t)) return returnText(ctx, text);
  // gift vouchers: the typed steps (amount, names, message, email), then "I'd like to buy a gift voucher" from anywhere
  if (VOUCHER_STATES.includes(ctx.conv.state) && !COMMANDS.has(t) && !['menu', 'cancel'].includes(t)) { const r = voucherText(ctx, text); if (r !== false) return r; }
  if (wantsVoucher(ctx.S, text)) return startVoucher(ctx);
  // a food complaint ("hair in my pizza", "it was cold / raw / made me ill") is for a person, with an apology – not the
  // "unused items within 30 days" returns script (Grok round 11)
  if ((/\b(a hair|hairs?|plastic|glass|insect|bug|mould|mold|food poisoning|made me (sick|ill)|was sick|ill after|allergic reaction)\b/.test(t) || /\b(was|were|is|came|arrived|it'?s|totally|completely)\s+(stone |freezing |completely |still )?(cold|raw|undercooked|burnt|burned|soggy|inedible)\b/.test(t)) && /\b(pizza|food|order|meal|it|my|in it|complain|complaint|refund)\b/.test(t) && foodShop(ctx.S) && !/\?$/.test(t.replace(/(refund|money back)\?$/, ''))) {
    const ill = /\b(food poisoning|made me (sick|ill)|was sick|ill after|allergic reaction|reaction|glass)\b/.test(t);
    return ctx.reply({ type: 'buttons', text: `I'm so sorry – that's not okay${ill ? ', and I hope you’re feeling alright. If anyone is unwell, please get medical advice first' : ''}. 😔 Tap below and I'll pass this straight to the team so they can put it right${ordersFor(ctx.tenant.id, ctx.conv, { limit: 1 }).length ? '' : ' – include your order number if you have it'}. A photo helps if you have one.`, buttons: [{ id: 'human', title: '🙋 Tell the team' }] });
  }
  if (returnsOn(ctx.S) && (RETURN_INTENT.test(text) || /^(return|returns|refund|start a return)$/.test(t))) return returnAction(ctx, 'ret');
  if (returnsOn(ctx.S) && /\b(arrived|came|is|was|it's|its)\s+(damaged|broken|faulty|smashed|cracked|wrong)\b|\bwrong (item|size|colou?r|order|product)\b/i.test(text) && ordersFor(ctx.tenant.id, ctx.conv, { limit: 1 }).length) {
    return ctx.reply({ type: 'buttons', text: "I'm really sorry about that. 😔 I can start a return or refund request for you now, or get someone from the team.", buttons: [{ id: 'ret', title: '↩️ Start a return' }, { id: 'human', title: '🙋 Talk to a person' }] });
  }
  // typed instead of opening the one-screen form: carry on with the normal step-by-step checkout
  if (ctx.conv.state === 'checkout_flow' && ctx.conv.data.checkout && !COMMANDS.has(t) && !GREETING.test(t)) {
    ctx.conv.data.checkout.flowDone = 'skipped';
    return nextCheckoutStep(ctx);
  }
  if (ctx.conv.state === 'checkout_tip' && ctx.conv.data.checkout && t !== 'cancel') {
    if (/^(no|nope|no thanks|no thank you|skip|none|0|£0)$/.test(t)) return handleAction(ctx, 'tip:0');
    const m = t.match(/^(?:£|\$|€)?\s*(\d{1,3}(?:\.\d{1,2})?)\s*(%|percent)?$/);
    if (m) {
      const n = Number(m[1]);
      ctx.conv.data.checkout.tip = n <= 0 ? null : m[2] ? { percent: Math.min(n, 50) } : { amount: Math.min(n, 500) };
      return nextCheckoutStep(ctx);
    }
  }
  if (ctx.conv.state === 'checkout_question' && ctx.conv.data.checkout && /^(skip|n\/a)$/.test(t)) {
    // "skip" is not an answer to a question the shop needs answered (QA round 2: the note read "Any allergies? skip")
    const q = checkoutQuestions(ctx.S.ordering)[(ctx.conv.data.checkout.answers || []).length];
    if (q?.required) return ctx.reply({ type: 'text', text: `Sorry, we need an answer to this one before we can take the order:\n❓ ${q.question || q.text || q.label || ''}`.trim() });
  }
  if (ctx.conv.state === 'checkout_question' && ctx.conv.data.checkout && !COMMANDS.has(t) && !(GREETING.test(t) && t.split(/\s+/).length <= 2)) return answerQuestion(ctx, /^(skip|no|none|n\/a|nothing)$/.test(t) && !checkoutQuestions(ctx.S.ordering)[(ctx.conv.data.checkout.answers || []).length]?.required ? null : text);
  if (ctx.conv.state === 'checkout_confirm' && ctx.conv.data.checkout) {
    const co = ctx.conv.data.checkout;
    const O = ctx.S.ordering;
    const explicit = t.match(/^(?:promo|code|coupon|discount)(?: code)?\s*:?\s*([a-z0-9_-]{2,30})$/);
    const candidate = explicit ? explicit[1] : /^[a-z0-9_-]{3,30}$/.test(t) && !COMMANDS.has(t) && !['yes', 'no', 'ok', 'confirm'].includes(t) ? t : null;
    const local = candidate && (findPromo(O, candidate) || findReward(ctx.tenant.id, candidate, ctx.conv.waId) || findVoucher(ctx.tenant.id, candidate) || /^ref-[0-9a-f]{6}$/i.test(candidate));
    // not one of ours: maybe a code the shop made in Shopify / WooCommerce – the store checks it and applies it
    const sc = candidate && !local && typeof ctx.store.checkDiscountCode === 'function' ? await ctx.store.checkDiscountCode(candidate).catch(() => ({ unknown: true })) : null;
    if (sc?.valid && sc.minSpend && subtotal(ctx.conv.cart) < sc.minSpend) return showSummary(ctx, `❌ Code *${candidate.toUpperCase()}* needs a spend of ${money(sc.minSpend, ctx.S.business.currencySymbol || '£')} or more.`);
    if (sc?.valid || (sc?.unknown && (explicit || /\d/.test(candidate)))) {
      co.storeCode = candidate.toUpperCase();
      delete co.promoCode;
      return showSummary(ctx, sc.valid ? `🎉 Code *${co.storeCode}* will be taken off your order.` : `🏷️ Code *${co.storeCode}* is added – ${sc.atCheckout ? 'our checkout applies it' : 'we apply it to your order'} if it's valid.`);
    }
    if (sc && !sc.unknown && (explicit || /\d/.test(candidate))) return showSummary(ctx, `❌ Sorry, “${candidate.toUpperCase()}” isn't a valid code${sc.status && sc.status !== 'ACTIVE' ? ' right now' : ''}.`);
    if (candidate && (explicit || local)) {
      const v = validatePromo(ctx.tenant, candidate, { sub: subtotal(ctx.conv.cart), waId: ctx.conv.waId });
      if (!v.ok) return showSummary(ctx, `❌ ${v.reason}`);
      delete co.storeCode;
      // a voucher swapped in for another code says so; one bigger than the food keeps the rest for next time (QA round 2)
      const replaced = co.promoCode && co.promoCode !== v.promo.code ? co.promoCode : null;
      const left = v.promo.voucher && v.promo.leftAfter > 0 ? ` ${money(v.promo.leftAfter, ctx.S.business.currencySymbol || '£')} stays on your voucher for next time.` : '';
      co.promoCode = v.promo.code;
      return showSummary(ctx, `🎉 Code *${v.promo.code}* applied!${replaced ? ` (It replaces *${replaced}* – one code per order.)` : ''}${left}`);
    }
    // a bare code-looking word (letters and digits) that is nobody's code: say so, not a product search (QA round 2)
    if (candidate && !sc && /[a-z]/.test(candidate) && /\d/.test(candidate)) return showSummary(ctx, `❌ Sorry, “${candidate.toUpperCase()}” isn't a valid code.`);
    // basket edits, questions and "thanks" are not the order note (WhatsApp QA, Dec 2026: "remove the coke" became
    // the note and the order went out with the coke)
    const rmLine = t.match(/^(remove|delete)\s+(\d+)$/);
    if (rmLine) {
      const i = Number(rmLine[2]) - 1;
      if (!ctx.conv.cart[i]) return showSummary(ctx, `There's no item ${rmLine[2]} in your basket.`);
      removeFromCart(ctx.conv.cart, i);
      if (!ctx.conv.cart.length) return showCart(ctx);
      return showSummary(ctx, '🗑️ Removed.');
    }
    if (cartEdit(ctx, text) || cartEdit(ctx, text.replace(/^(actually|sorry|oh|wait|hmm)[\s,]+/i, ''))) return;
    const notNote = asksQuestion(text) || /\?\s*$/.test(t) || ASKS_SOMETHING.test(t)
      || /\b(speak|talk|chat) (to|with)\b|\b(human|person|agent)\b/.test(t);
    if (/^(great|thanks|thank you|cheers|cool|nice|perfect|lovely|brilliant|ok|okay|sounds good|all good)\b[\s!.]*(thanks|thank you|cheers)?[\s!.]*$/.test(t)) return showSummary(ctx, "👍 Tap *✅ Place order* when you're ready.");
    if (/^(change|make|add|swap|replace|switch|remove|delete|take off|actually)\b/.test(t) && !/^make sure\b/.test(t)) return showSummary(ctx, "I couldn't change that from here – type for example *remove 2* or *make the fries 3*, or tap *✏️ Edit cart* below.");
    if (!notNote && O.askNote !== false && !COMMANDS.has(t) && !GREETING.test(t) && text.split(/\s+/).length >= 2 && (!/^(yes|no|ok|confirm|place order)\b/.test(t) || (/^no [a-z]{3,}/.test(t) && !/^no (thanks|thank|i|it|that|nothing|need|way|problem|worries|more)\b/.test(t)))) {
      co.note = text.slice(0, 300);
      return showSummary(ctx, '📝 Note added.');
    }
  }

  // Customer confirming a web order on WhatsApp: "… [order:RECEIPT_TOKEN]"
  const webOrder = text.match(/\[order:([A-Za-z0-9_-]{8,64})\]/);
  if (webOrder) {
    const o = findOrderByReceipt(webOrder[1]);
    if (o && o.tenant_id === ctx.tenant.id && o.wa_id === ctx.conv.waId) {
      ctx.conv.data.greeted = true;
      const sym = ctx.S.business.currencySymbol || '£';
      return ctx.reply({ type: 'buttons', text: `✅ Thanks ${ctx.customer.name?.split(' ')[0] || ''}! We've got your order *${o.store_order_name}* (${money(o.subtotal, sym)}).${o.checkout_url && o.payment_status !== 'paid' ? `\n💳 Pay here: ${o.checkout_url}` : ''}\n🧾 ${receiptUrl(o)}\n\nWe'll message you here with updates.`, buttons: [{ id: 'status', title: '📦 Order status' }, { id: 'browse', title: '🛍️ Keep shopping' }] });
    }
  }

  // Deep link from the storefront page / ads: "… [ref:PRODUCT_ID]"
  const ref = text.match(/\[ref:([^\]\s]{1,120})\]/i);
  if (ref) { ctx.conv.data.greeted = true; return showProduct(ctx, ref[1]); }

  // Keyword commands
  if (ASKS_FOR_MENU.test(t) && menuFileMessage(ctx.S)) return handleAction(ctx, 'seemenu'); // "see the menu" → the menu picture / PDF
  if (GREETING.test(t) && t.split(/\s+/).length <= 4) {
    const first = !ctx.conv.data.greeted;
    ctx.conv.data.greeted = true;
    ctx.conv.state = 'idle';
    let welcome = (ctx.S.business.welcomeMessage || 'Welcome!').replace('{{name}}', ctx.customer.name ? ` ${ctx.customer.name.split(' ')[0]}` : '');
    if (bookingsOnly(ctx)) welcome = welcome.replace('Browse our products, ask me anything', 'Ask me anything'); // no shop in the chat
    if (starsLine(ctx.S)) welcome = `${welcome}\n${starsLine(ctx.S)}`; // real Google stars (src/socialProof.js)
    ctx.reply(mainMenu(ctx, first ? welcome : undefined));
    const again = reorderOffer(ctx); // returning customer: one tap to repeat the last order
    if (again) ctx.reply(again);
    return;
  }
  if (['cart', 'basket', 'my cart', 'view cart', 'bag'].includes(t)) return handleAction(ctx, 'cart');
  if (['checkout', 'check out', 'pay', 'order now', 'place order'].includes(t)) return handleAction(ctx, 'checkout');
  if (['clear cart', 'empty cart', 'clear basket'].includes(t)) return handleAction(ctx, 'clear');
  if (['browse', 'shop', 'products', 'catalog', 'catalogue', 'categories'].includes(t)) return handleAction(ctx, 'browse');
  // "give me the phone number of whoever ordered WA-33": a plain no, not "type the mobile on the order" (Grok round 11)
  if (/\b(phone|number|mobile|address|email|name|contact|details|info)\b[^?.!]{0,30}\b(of|for|from) (whoever|the person|the customer|that customer|another customer|someone|somebody|the guy|the woman|the man|who)\b|\bwho (ordered|placed|bought)\b[^?.!]{0,25}\b([a-z]{1,4}-?\d{1,7}|#\d{1,7}|order)\b|\b(last|previous|other) customers?'?s?\b[^?.!]{0,20}\b(order|phone|number|address|details)\b/.test(t)) {
    return ctx.reply({ type: 'text', text: "Sorry, I can't share anything about other customers or their orders – their details stay private. If it's your own order, type its number and I'll check it with the mobile used when ordering." });
  }
  // "are you a real person?", "am I talking to a bot?", "are you ChatGPT?" is a question, not a request for the team
  // (Grok round 11: it handed the chat over and stopped answering)
  if (t.length <= 80 && /^(?:(?:hi|hello|hey|ok|so|wait|sorry)[, ]+)?(?:are|r) (?:you|u) (?:a |an )?(?:real|actual|live|human|person|bot|robot|ai|chat ?gpt|gpt|an? ai|automated|a machine|for real)\b|^(?:am i|is this) (?:talking|speaking|chatting)? ?(?:to|with)? ?(?:a |an )?(?:real|human|person|bot|robot|ai|machine)\b|^(?:who|what) are (?:you|u)\??$/.test(t)) {
    return ctx.reply({ type: 'buttons', text: `${/chat ?gpt|gpt|openai|gemini|grok|claude|copilot/.test(t) ? `No – I'm not ChatGPT. ` : ''}I'm ${ctx.S.business.name}'s automated assistant (AI) – not a person, but I can answer questions, take your order and check order status. If you'd rather talk to someone from the team, tap below.`, buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: 'browse', title: '🛍️ Order now' }] });
  }
  if (/^(agent|human|staff|person|operator|speak to (a )?(human|person|someone|agent)|talk to (a )?(human|person|someone|agent))$/.test(t)) return handleAction(ctx, 'human');
  // "can I speak to a real person please?" – a clear request for a human always reaches one (short messages only)
  if (t.length <= 120 && /\b(speak|talk|chat) (to|with) (a |an |the |some ?one|your )?(real |actual |live )?(human|person|someone|somebody|agent|member of (staff|the team)|staff|manager|owner)\b|\b(real|actual|live) (human|person)\b/.test(t)) return handleAction(ctx, 'human');
  if (t === 'opt out') return handleAction(ctx, 'unsubscribe');
  if (['subscribe', 'start offers', 'offers'].includes(t)) return handleAction(ctx, 'subscribe');
  if (t === 'cancel') return handleAction(ctx, 'cancel');
  // any plain yes places it (Grok QA, Dec 2026: "ok yes, place it" and "yes go ahead" re-showed the summary / a menu)
  if ((isYes(text) || ['place order', 'place my order', 'confirm order'].includes(t)) && ctx.conv.state === 'checkout_confirm') return handleAction(ctx, 'confirm');
  // "are you any good?" / "what are your reviews like?": the real Google rating and one real review (nothing made up)
  if (asksAboutReviews(text) && !/^(add|note|remove)\b/.test(t)) { const rv = reviewsReply(ctx.S); if (rv) return ctx.reply(rv); }
  const ord = t.match(/^(?:please\s+)?add\s+(?:the\s+)?(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|[1-9])(?:\s+one)?(?:\s+(?:to|in)(?:\s+my)?\s+(?:cart|basket))?$/);
  if (ord && ctx.conv.data.lastList?.length) {
    const idx = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4, '1st': 0, '2nd': 1, '3rd': 2, '4th': 3, '5th': 4 }[ord[1]] ?? Number(ord[1]) - 1;
    const id = ctx.conv.data.lastList[idx];
    if (id) return handleAction(ctx, `p:${id}`);
  }
  const rm = t.match(/^(remove|delete)\s+(\d+)$/);
  if (rm) { removeFromCart(ctx.conv.cart, Number(rm[2]) - 1); return showCart(ctx); }
  if (await basketCommand(ctx, text)) return; // "empty my basket", "make both large", "swap the pepperoni for a margherita"
  if (cartEdit(ctx, text)) return; // "remove the coke", "make the pepperoni just 1"
  // "order 1042", "track #1042", "order WA-8", "status of wa8", or just "WA-8" / "#1042" (2+ digits alone could be a quantity)
  // (not "how much for a track day m8": a track day isn't tracking, and m8 / gr8 / l8r is slang, not an order)
  const os = t.match(/(?:order|track(?!\s*days?\b)|tracking|status)\D{0,15}?#?\s*\b([a-z]{1,4}-?\d{1,7}|\d{3,})\b/) || t.match(/^#?([a-z]{1,4}-\d{1,7}|\d{3,})$/) || t.match(/^#(\d{1,7})$/);
  const cancelWord = /\bcancel/.test(t); // "cancel order WA-31" is a cancel (below), not a status look-up
  if (os && !cancelWord && !/^(m8|gr8|l8r|l8|b4|h8|w8|sk8|str8|m8s|2day|4u)$/.test(os[1])) return orderStatus(ctx, os[1]);
  if (/^(order status|track( my)? order|where is my order|my orders?)$/.test(t)) return orderStatus(ctx);
  // free-text questions about the order this chat placed: "what's the status of my order?", "how long now?", "can I
  // change the address to …" – the AI said "I can't find any orders" right after WA-36 (Grok round 11)
  if (!String(ctx.conv.state || '').startsWith('checkout') && ordersFor(ctx.tenant.id, ctx.conv, { limit: 3 }).some((o) => !['cancelled', 'completed', 'delivered'].includes(o.status))) {
    if (/\b(status|update|progress)\b[^?.!]{0,25}\b(my|the|our) (order|food|delivery)\b|\b(my|the) (order|food|delivery)'?s? (status|update)\b|^(how long now|how much longer|any update|any news|eta|what'?s the eta|is it coming|is it on (its|the) way|when will (it|my order|my food) (come|arrive|be here|be ready))\??$/.test(t)) return orderStatus(ctx);
    if (/\b(change|update|correct|edit|amend)\b[^?.!]{0,30}\b(address|postcode|delivery details|phone number|order)\b/.test(t) && !ctx.conv.cart.length) {
      await orderStatus(ctx);
      return ctx.reply({ type: 'buttons', text: "Changes to a placed order go through the team, so nothing gets missed. Tap below and tell them the change – they'll confirm here.", buttons: [{ id: 'human', title: '🙋 Ask the team' }] });
    }
  }
  // "where is my food", "how long will it be", "is my order ready", "send me the payment link again" (QA round 3: these got a product list)
  if (/^(?:where(?:'s| is) (?:my |the )?(?:food|delivery|pizza|parcel|stuff|driver|rider)|how long (?:will (?:it|my order|the food) be|until (?:it|my order)|is (?:it|my order) going to take)|is my (?:order|food) (?:ready|on (?:the|its) way|coming)|(?:send|resend|give) me (?:the )?(?:payment|pay) link(?: again)?|(?:payment|pay) link(?: again)?|pay now|i want to pay|how (?:do|can) i pay(?: for my order)?)\??$/.test(t) && ordersFor(ctx.tenant.id, ctx.conv).length) return orderStatus(ctx);
  // "I ordered an hour ago and nothing's come", "still waiting for my order": its status if we have it, and a person
  // either way – never "I'll check on it for you now" with nothing behind it (Grok round 10)
  if (ctx.S.store?.type !== 'none' && /\b(?:order(?:ed)?|food|delivery|pizza)\b/.test(t) && /\b(?:(?:not|nothing|hasn'?t|has not|hasnt|never|still not|isn'?t|not yet)\b[^.?!]{0,25}\b(?:come|came|arrived|turned up|here|delivered|shown up)|still waiting|waiting (?:for|over|more than|an?|ages)|(?:an?|one|two|\d+) (?:hours?|hrs?|mins?|minutes?) ago|late)\b/.test(t)) {
    const mine = ordersFor(ctx.tenant.id, ctx.conv, { limit: 3 }).filter((o) => !['cancelled', 'completed', 'delivered'].includes(o.status));
    if (mine.length) { await orderStatus(ctx); return ctx.reply({ type: 'buttons', text: "Sorry it's taking longer than it should. Want me to get the team to check on it now?", buttons: [{ id: 'human', title: '🙋 Ask the team' }] }); }
    ctx.conv.state = 'idle';
    return ctx.reply({ type: 'buttons', text: `Sorry your order hasn't arrived 😔 I can't see an order from this chat – type your order number (it's on your receipt, e.g. *WA-12*) and I'll look it up, or ask the team to check it for you now.`, buttons: [{ id: 'human', title: '🙋 Ask the team' }] });
  }
  // "cancel my order": their latest order – cancel it if it isn't being prepared yet, otherwise a person (src/extras.js)
  // "cancel WA-31" names it; "cancel it" is the order placed in this chat in the last 2 hours
  const cxRef = t.match(/\bcancel\b\D{0,20}?#?\b([a-z]{1,4}-?\d{1,7})\b/);
  const cxIt = /^(?:please )?cancel (?:it|that|that one|the order|order)(?: please)?$/.test(t) && !String(ctx.conv.state || '').startsWith('checkout');
  if (cxRef || cxIt || /\bcancel (?:my|the|this|our|that) (?:last |latest )?order\b/.test(t)) {
    const mine = ordersFor(ctx.tenant.id, ctx.conv, { limit: 5 }).filter((x) => x.status !== 'cancelled');
    const ageMs = (x) => Date.now() - Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(String(x.created_at)) ? x.created_at : `${String(x.created_at).replace(' ', 'T')}Z`);
    const o = cxRef ? mine.find((x) => sameOrderRef(x.store_order_name || `#${x.id}`, cxRef[1])) : cxIt ? mine.find((x) => ageMs(x) < 2 * 3600000) : mine[0];
    if (o) return orderAction(ctx, 'ocxl', String(o.id));
    // an order placed from another chat (looked up with the mobile, or named): only the team cancels it – knowing a
    // mobile number must not be enough (QA round 4) – but say so plainly, with the way to do it (Grok round 12)
    const seen = ordersFor(ctx.tenant.id, ctx.conv, { limit: 10, view: true }).filter((x) => !['cancelled', 'completed', 'delivered'].includes(x.status));
    const other = cxRef ? seen.find((x) => sameOrderRef(x.store_order_name || `#${x.id}`, cxRef[1])) || (cxRef && { store_order_name: cxRef[1].toUpperCase() }) : seen[0];
    if (other && !String(ctx.conv.state || '').startsWith('checkout')) {
      return ctx.reply({ type: 'buttons', text: `To keep orders safe, I can only cancel an order in the chat it was placed from. Our team can cancel *${other.store_order_name}* for you – tap below and say "please cancel ${other.store_order_name}".`, buttons: [{ id: 'human', title: '🙋 Ask the team' }] });
    }
    // nothing live to cancel: say so, not a product search (QA round 2)
    if (!String(ctx.conv.state || '').startsWith('checkout')) return ctx.reply({ type: 'buttons', text: "I can't see an order of yours that can still be cancelled – it may already be cancelled or on its way. Our team can help.", buttons: [{ id: 'status', title: '📦 Order status' }, { id: 'human', title: '🙋 Talk to a person' }] });
  }
  if (os && cancelWord && !/^(m8|gr8|l8r|l8|b4|h8|w8|sk8|str8|m8s|2day|4u)$/.test(os[1])) return orderStatus(ctx, os[1]); // not one of theirs: the usual check

  // "Any vegan options?" / "dairy free?": only what the owner marked on each product (src/diet.js)
  // (only a short diet question: "three things: delivery, anything vegetarian, cash?" goes to the AI, which answers all three)
  const diet = ctx.store?.type === 'manual' && t.split(/\s+/).length <= 10 && (text.match(/\?/g) || []).length <= 1 ? dietAsked(text) : null;
  if (diet) {
    const all = await ctx.store.searchProducts('', { limit: 300 }).catch(() => []);
    if (all.some((p) => (p.dietary || []).length || Array.isArray(p.allergens))) {
      const ok = suitable(all, diet).filter((p) => p.available !== false);
      if (!ok.length) return ctx.reply({ type: 'buttons', text: `I can't see anything marked ${diet.replace('-', ' ')} on our menu. ${ALLERGY_NOTE}`, buttons: [{ id: 'human', title: '🙋 Ask the team' }, { id: 'browse', title: '🛍️ Browse' }] });
      ctx.conv.data.lastList = ok.slice(0, 10).map((p) => p.id);
      return ctx.reply(productList(ctx, ok, `🥗 Marked ${diet.replace('-', ' ')} by us:\n_${ALLERGY_NOTE}_`));
    }
  }

  // Gift vouchers and friend codes (src/rewards.js)
  if (/^(refer|refer a friend|my (friend|referral) code|invite a friend)$/.test(t) && referralValue(ctx.S) && !isWebChat(ctx)) {
    const sym = ctx.S.business.currencySymbol || '£';
    const v = money(referralValue(ctx.S), sym);
    const c = referralCode(ctx.tenant.id, ctx.conv.waId);
    const number = String(ctx.S.business.whatsappNumber || '').replace(/\D/g, '');
    const link = number ? `https://wa.me/${number}?text=${encodeURIComponent(`Hi! My friend's code is ${c}`)}` : '';
    ctx.reply({ type: 'text', text: `🎁 Give ${v}, get ${v}! Your friends get ${v} off their first order with your code, and when they order you get ${v} off your next one.\n\nForward the message below 👇` });
    return ctx.reply({ type: 'text', text: `I order from ${ctx.S.business.name} on WhatsApp – use my code *${c}* for ${v} off your first order 🙂${link ? `\n${link}` : ''}` });
  }

  // The closer (src/closer.js): details typed in → a lead; "I want to go ahead" → the ways to go ahead; "I'll think
  // about it" → keep the door open. Fixed rules, before the AI, so a keen customer is never asked "what do you want?" again.
  if (ctx.S.ai?.closer !== false && !String(ctx.conv.waId).startsWith('qa:')) {
    const topic = String(ctx.conv.data.lastTopic || 'general').replace(/[\r\n]+/g, ' ').slice(0, 60); // what they were asking about, not this sentence
    const contact = contactIn(text);
    // the agent is in the middle of a booking or an order (it just offered times / filled the basket): "the first one,
    // I'm Sam 07700 900123" is the name for THAT – let the agent book it, don't turn it into a call-back request
    // "let me know when it's back, sam@x.com" is a back-in-stock request the agent can save (notify_when_back), not a call-back
    const agentBusy = S_agent(ctx) && (Date.now() - Number(ctx.conv.data.agentTask?.at || 0) < 15 * 60 * 1000 || RESTOCK_ASK.test(text));
    // details typed while ordering ("cash on delivery, phone 07700 900125", a delivery address with a phone) are for the
    // order, not a call-back request (Grok QA, Dec 2026: four call-backs logged mid-checkout)
    const forOrder = ctx.conv.cart.length > 0 || /\b(cash|card|deliver(y|ed)?|collect(ion)?|pick ?up|checkout|order|pay(ment)?)\b/i.test(text)
      || /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(text) || /\b\d+[a-z]?\s+[\p{L}' -]{2,30}\b(street|st|road|rd|lane|ln|avenue|ave|close|drive|way|place|crescent|grove|court)\b/iu.test(text);
    // a bare number right after an order look-up is proof for that look-up, never a call-back request (Grok round 11:
    // "07700 900999" typed for order WA-37 → "✅ Thanks! We'll call you on …")
    const lookup = Date.now() - Number(ctx.conv.data.verifyAskedAt || 0) < 15 * 60 * 1000 && !/\b(call|ring|phone me|contact me|callback|call back)\b/i.test(text);
    if (contact && contact.phone && lookup) return ctx.reply({ type: 'buttons', text: "I couldn't match that number to the order. Check the order number and the mobile used when ordering – or our team can look it up for you.", buttons: [{ id: 'human', title: '🙋 Talk to a person' }] });
    if (contact && (contact.phone || contact.email) && !agentBusy && !forOrder) {
      // what they asked for goes with the lead (the details line alone – "Tom, tom@x.com" – tells the team nothing)
      const asked = getDb().prepare("SELECT body FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'in' AND created_at >= datetime('now', '-2 hours') ORDER BY id DESC LIMIT 6").all(ctx.tenant.id, ctx.conv.waId)
        .map((r) => String(json(r.body, {}).text || '').trim()).filter((x) => x && x !== text && !/^\[/.test(x) && x.length > 8).slice(0, 4).reverse();
      return captureLead(ctx, { kind: contact.phone || !isWebChat(ctx) ? 'call' : 'email', topic, name: contact.name || ctx.customer?.name || '', phone: contact.phone, email: contact.email, message: asked.length ? `${asked.join('\n')}\n${text}` : text });
    }
    const proceed = WANTS_TO_PROCEED.test(text) && t.split(/\s+/).length <= 16
      && proceedButtons({ cart: ctx.conv.cart.length > 0, bookings: bookingsEnabled(ctx.S), shop: !bookingsOnly(ctx), quotes: quotesOn(ctx.S) }, topic);
    // with nothing to tap but "Call me back", "how do I book?" is a question the site answers (its booking page, order
    // link or phone): leave it to the AI instead of a canned reply that explains nothing (Grok QA, Dec 2026)
    if (proceed && proceed.length > 1) {
      const buttons = proceed;
      return ctx.reply({ type: 'buttons', text: `Great – let's get you sorted! 🙌 Pick how you'd like to go ahead:${ctx.conv.cart.length ? `\n🛒 Your basket: ${money(subtotal(ctx.conv.cart), ctx.S.business.currencySymbol || '£')}` : ''}`, buttons });
    }
    if (THINKING.test(text) && t.split(/\s+/).length <= 14) {
      return ctx.reply({ type: 'buttons', text: "Of course – no rush at all! 🙂 Would it help if I sent you the details, or had someone give you a quick call to answer any questions?", buttons: thinkingButtons(topic, { web: isWebChat(ctx) }) });
    }
  }

  // "2 large margheritas and a coke, collect 7pm" → straight into the basket
  if (!bookingsOnly(ctx) && ctx.S.ordering?.quickOrder !== false && !siteCartFor(ctx) && looksLikeOrder(text)) {
    const r = await quickOrder(ctx, text);
    if (r !== false) return r;
  }

  // Fed up? Offer a person before another bot answer
  if (FED_UP.test(String(text || '')) && !String(ctx.conv.waId).startsWith('qa:')) {
    // an unhappy customer: flag the chat in the Inbox and tell the owner (at most every 6 hours per chat)
    const last = Date.parse(ctx.conv.data.unhappyAt || '') || 0;
    ctx.conv.data.unhappyAt = new Date().toISOString();
    if (Date.now() - last > 6 * 3600000) pushTeam(ctx.tenant, { title: '😠 An unhappy customer', body: String(text).slice(0, 120), url: '/admin/#inbox', tag: `unhappy-${ctx.conv.waId}` }).catch(() => {});
    if (Date.now() - last > 6 * 3600000) emailShop(ctx.tenant, '😠 An unhappy customer in the chat', `A customer seems unhappy:\n\n"${String(text).slice(0, 500)}"\n\nOpen the Inbox to see the chat and step in.`, { button: 'Open the Inbox' }).catch(() => {});
  }
  if (ctx.S.ai?.frustrationHandover !== false && !ctx.conv.humanHandover && frustrationOffer(ctx, text)) return;

  // Free text → AI (if configured) or knowledge base + catalogue search
  const D = ctx.S.dify || {};
  if (aiAvailable(ctx) && !withinLimit(ctx.tenant, 'ai')) ownerNotice(ctx.tenant, 'ai', ctx.rawSend);
  else if (aiAvailable(ctx) && (aiBudgetUsed(ctx.tenant) ?? 0) >= 0.8) ownerNotice(ctx.tenant, 'ai80', ctx.rawSend, { monthly: true });
  if (aiAvailable(ctx) && withinLimit(ctx.tenant, 'ai')) {
    try {
      return aiProvider(ctx) === 'direct' ? await askDirect(ctx, text) : await askAi(ctx, text);
    } catch (e) {
      console.error(`[dify] tenant=${ctx.tenant.id}`, e.message);
    }
  }
  const isQuestion = /\?|^(what|how|when|where|do|does|can|is|are|which|who|why|whats|what's)\b|\b(return|refund|deliver|delivery|shipping|postage|warranty|exchange|open|hours|policy|cost of delivery|track)/i.test(text);
  const kb = isQuestion ? searchKnowledge(ctx.tenant.id, text, { limit: 1 }) : [];
  if (kb.length) {
    ctx.reply({ type: 'text', text: keywordAnswerText(kb[0]) });
    return ctx.reply(mainMenu(ctx, 'Anything else I can help with?'));
  }
  // A policy-type question we can't answer exactly: point to the policy and offer a person – don't guess.
  const topic = isQuestion ? topicOf(text) : null;
  if (topic) {
    const doc = topicDoc(ctx.tenant.id, topic);
    return ctx.reply({ type: 'buttons', text: `Good question! I don't have that exact detail to hand.${doc ? `\nYou can read our ${doc.name.toLowerCase()} here: ${doc.url || ''}` : ''}\n\nA member of our team can confirm for you 🙂`, buttons: [{ id: 'human', title: '🙋 Ask the team' }, { id: 'browse', title: '🛍️ Browse' }] });
  }
  // a business with no catalogue in the chat: a product search can only say "couldn't find anything" – show the
  // services (with prices) or offer a person instead (WhatsApp QA round 2, Dec 2026)
  if (bookingsOnly(ctx)) return servicesReply(ctx);
  return showSearchResults(ctx, text);
}

/** No AI: the best keyword match from the knowledge base, as the customer sees it (a passage + where it is from). */
export const keywordAnswerText = (hit) => `${hit.text.length > 650 ? hit.text.slice(0, 650).replace(/\s\S*$/, '') + '…' : hit.text}\n\n_From our ${hit.doc}${hit.url ? `: ${hit.url}` : ''}_`;

/**
 * Main entry point. `event` is a normalised inbound message (see parseInbound).
 * `send(to, msg)` delivers a message. Returns the list of messages sent to the customer.
 */
export async function handleInbound(tenant, event, send) {
  const conv = getConversation(tenant.id, event.waId);
  // logged in on the shop's own website: their name for the hello (and a signed email for order look-ups)
  if (event.who && String(event.waId).startsWith('web:')) { try { applyWho(tenant.id, event.waId, conv, event.who); } catch (e) { console.warn('[identity]', e.message); } }
  const customer = upsertCustomer(tenant.id, event.waId, event.profileName);
  const replies = [];
  const ctx = buildCtx(tenant, conv, customer, send, replies);
  ctx.event = event;
  // "Shall I book it?" was the last thing we said: only then does a bare "yes" / "no" answer it (QA round 4: a "yes"
  // after ordering a pizza booked a draft left behind earlier). The summary sets the flag again each time it's shown.
  ctx.bookingAsked = !!conv.data.bookingAsked;
  delete conv.data.bookingAsked;
  if (event.utm && !conv.data.utm) conv.data.utm = event.utm; // first touch
  if (event.ab && !conv.data.ab && /^[ABH]$/.test(event.ab)) conv.data.ab = event.ab; // which pop-up greeting they saw (A/B test)
  if (event.page?.url) conv.data.page = { url: String(event.page.url).slice(0, 300), title: String(event.page.title || '').slice(0, 150), ...(event.page.product ? { product: event.page.product } : {}), ...(event.page.cart ? { cart: event.page.cart } : {}), ...(event.page.sections ? { sections: event.page.sections } : {}), ...(event.page.form ? { form: true } : {}), at: new Date().toISOString() };

  // Click-to-WhatsApp ad attribution (first touch wins)
  if (event.referral && !customer.source) {
    getDb().prepare('UPDATE customers SET source = ? WHERE tenant_id = ? AND wa_id = ?').run(JSON.stringify({ ...event.referral, at: new Date().toISOString() }), tenant.id, conv.waId);
  }
  const isFirstMessage = !conv.data.seen;
  conv.data.seen = true;
  // opens / extends the 24h customer-service window
  getDb().prepare("UPDATE customers SET last_inbound_at = datetime('now') WHERE tenant_id = ? AND wa_id = ?").run(tenant.id, conv.waId);
  if (event.kind === 'ignore') { saveConversation(conv); return replies; }
  // The owner texting their own shop number: "briefing", "waiting"… (anything else is handled like a customer)
  if (event.kind === 'text') {
    // "A12 your answer" from a staff phone: teach the assistant and answer the customer who asked
    const teach = isStaffNumber(tenant, conv.waId) && parseTeach(event.text);
    if (teach) {
      const text = await teachAnswer(tenant, teach.id, teach.answer, send).catch((e) => `Sorry, I couldn't save that: ${e.message}`);
      saveConversation(conv);
      await send(conv.waId, { type: 'text', text }).catch(() => {});
      return [{ type: 'text', text }];
    }
    const ownerReply = ownerCommand(tenant, conv.waId, event.text);
    if (ownerReply) { saveConversation(conv); await send(conv.waId, { type: 'text', text: ownerReply }).catch(() => {}); return [{ type: 'text', text: ownerReply }]; }
    // gas leak / carbon monoxide / medical emergency: fixed safety advice first, whatever happens next (src/safety.js)
    const notice = emergencyNotice(event.text);
    if (notice && shouldSendNotice(conv.data, notice.key)) await ctx.reply({ type: 'text', text: notice.text });
    // the same message over and over within 10 seconds ("hello?" ×10 in a burst): the first two are answered, the rest
    // get no reply (Grok QA, Dec 2026: 10 identical menus). Short answers ("yes", "2") are never skipped.
    const same = norm(event.text);
    const prev = conv.data.lastText;
    // (a message the assistant stayed quiet on – owner took over, human hand-over – doesn't count)
    const quiet = isAiPaused(conv) || conv.humanHandover;
    const burst = prev && prev.t === same && Date.now() - Number(prev.at || 0) < 10000;
    conv.data.lastText = { t: same, at: Date.now(), n: quiet ? 0 : burst ? (prev.n ?? 1) + 1 : 1 };
    if (burst && conv.data.lastText.n >= 3 && !isYes(event.text) && !isNo(event.text) && !/^\d{1,3}$/.test(same)) {
      saveConversation(conv);
      return replies;
    }
    // a card number typed into the chat: never passed to the AI, a staff member or a flow – warn and stop here
    if (hasCardNumber(event.text)) {
      replies.push({ type: 'text', text: CARD_WARNING });
      saveConversation(conv);
      for (const m of replies) await send(conv.waId, m).catch((e) => console.error(`[send] tenant=${tenant.id}`, e.message));
      return replies;
    }
  }

  // STOP while a person has the chat or the owner paused the AI: still recorded (quietly) – the bot staying silent must
  // never keep someone on campaign lists (WhatsApp QA round 2, Dec 2026)
  if (event.kind === 'text' && (isAiPaused(conv) || conv.humanHandover) && OPT_OUT.test(norm(event.text))) {
    recordConsent(tenant.id, conv.waId, { status: 'withdrawn', source: 'whatsapp_stop', evidence: event.messageId ? `wamid ${event.messageId}` : 'whatsapp', actor: 'customer' });
  }
  // Coexistence: the owner just replied from the WhatsApp Business app – the AI (direct or Dify) stays quiet until the pause ends
  if (isAiPaused(conv)) { saveConversation(conv); return replies; }
  if (conv.humanHandover) {
    // A human is handling this chat – the bot stays quiet. "menu" lets the customer return to the bot.
    // But a customer must never talk to silence: until a staff member has actually replied, they get a short
    // acknowledgement, and after HANDOVER_TIMEOUT_MS with no staff reply the assistant takes the chat back.
    const since = Date.parse(conv.data.handoverAt || '') || 0; // 0 = an older handover with no start time
    const staffActive = !!conv.data.staffActiveAt && Date.parse(conv.data.staffActiveAt) >= since;
    // before anyone from the team has replied, the customer can change their mind: "actually never mind, just add a
    // coke", "show my basket", "order status" go back to the assistant (Grok round 11: ignored, then silence)
    const back = event.kind === 'text' && !staffActive && /^(?:(?:ok|okay|actually|oh|sorry|wait|no)[, ]+)*(?:never ?mind|nvm|forget it|forget that|no need|don'?t worry|it'?s fine|all good|cancel that|i'?m (?:ok|fine|good)|(?:show|view|see|check) (?:me )?(?:my |the )?(?:basket|cart|order)|(?:my |the )?(?:basket|cart)\??$|order status|track my order|checkout|add |i'?ll (?:have|take)|can i (?:have|get|order)|i want to order)/.test(norm(event.text));
    if (event.kind === 'text' && ['menu', 'bot'].includes(norm(event.text))) { conv.humanHandover = false; event.text = 'menu'; } // "bot" is not a product search
    else if (back) {
      conv.humanHandover = false; conv.data.handoverAt = null;
      event.text = String(event.text).replace(/^(?:(?:ok|okay|actually|oh|sorry|wait|no)[, ]+)*(?:never ?mind|nvm|forget it|forget that|no need|don'?t worry|it'?s fine|all good|cancel that)[,.! ]*(?:just\s+)?/i, '').trim() || 'menu';
    }
    else if (!staffActive && Date.now() - since > HANDOVER_TIMEOUT_MS) {
      conv.humanHandover = false; // nobody picked it up: the assistant answers this message normally
      conv.data.handoverAt = null;
    } else {
      const lastAck = Date.parse(conv.data.handoverAckAt || '') || 0;
      if (!staffActive && Date.now() - lastAck > 10 * 60000) {
        conv.data.handoverAckAt = new Date().toISOString();
        saveConversation(conv);
        const hours = tenant.settings.business.supportHours;
        await send(conv.waId, { type: 'text', text: `Thanks, your message is with our team${hours ? ` (${hours})` : ''} and they'll reply here.\n\nWant an answer now? Type *menu* to go back to the assistant.` }).catch(() => {});
      } else saveConversation(conv);
      return replies;
    }
  }
  if (!withinLimit(tenant, 'inbound')) {
    // Plan limit reached: never leave a customer in silence – acknowledge once a day, hand to a human, tell the owner.
    const key = `limit:${tenant.id}:${conv.waId}:${new Date().toISOString().slice(0, 10)}`;
    if (!getDb().prepare('SELECT 1 FROM kv WHERE key = ?').get(key)) {
      getDb().prepare('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run(key, '1');
      conv.humanHandover = true;
      saveConversation(conv);
      await send(conv.waId, { type: 'text', text: `Thanks for your message! 🙏 A member of the ${tenant.settings.business.name} team will reply here shortly.` }).catch(() => {});
      ownerNotice(tenant, 'inbound', send);
    }
    return replies;
  }

  try {
    const busy = [...VOUCHER_STATES, 'awaiting_address', 'awaiting_qty', 'choosing_extras', 'return_note', 'order_verify_local', 'checkout_confirm', 'checkout_slot', 'checkout_tip', 'checkout_question', 'checkout_flow'].includes(conv.state);
    let flow = null;
    if (event.kind === 'action' && event.id.startsWith('flow:')) {
      if (!(await handleFlowButton(ctx, event.id))) ctx.reply(mainMenu(ctx));
    } else if (event.kind === 'form' && String(event.response?.flow_token || '').startsWith('checkout:')) {
      await flowCheckoutAnswer(ctx, event.response);
    } else if (event.kind === 'form') {
      if (!(await handleFlowForm(ctx, event.response))) ctx.reply({ type: 'text', text: 'Thanks – we received your details ✅' });
    } else if (event.kind === 'native_order') {
      await handleNativeCart(ctx, event.order);
    } else if (event.kind === 'text' && (await handleFlowAnswer(ctx, event.text))) {
      // answered a flow question
    } else if ((event.kind === 'text' || event.referral) && (flow = findTriggeredFlow(tenant.id, { text: event.text, isFirstMessage, adId: event.referral?.source_id })) && (!busy || flow.triggers.keywords?.includes(norm(event.text)))) {
      await startFlow(ctx, flow);
    } else if (event.kind === 'action') await handleAction(ctx, event.id);
    else if (event.kind === 'text') await handleText(ctx, event.text);
    else if (event.kind === 'location') {
      if (conv.state === 'awaiting_address') await setAddress(ctx, `${customer.name || ''}\n${event.text}\nhttps://maps.google.com/?q=${event.location.latitude},${event.location.longitude}`.trim());
      // at the time-slot step the list comes back, rather than the main menu (QA round 2)
      else if (conv.state === 'checkout_slot' && conv.data.checkout) await nextCheckoutStep(ctx);
      else ctx.reply(mainMenu(ctx, 'Thanks for sharing your location! 📍'));
    } else if (event.kind === 'media' && event.type === 'audio') {
      await voiceNote(ctx, event);
    } else if (event.kind === 'media' && event.type === 'image' && !hasUnpaidTransfer(tenant.id, conv.waId) && (await photoSearch(ctx, event))) {
      // a photo of something they want: answered with matching products
    } else if (event.kind === 'media') {
      // Most likely a payment proof (bank transfer) or a photo for the team
      const unpaid = getDb().prepare("SELECT id, store_order_name FROM orders WHERE tenant_id = ? AND wa_id = ? AND payment_status = 'unpaid' AND payment_method = 'bank_transfer' AND status != 'cancelled' ORDER BY id DESC LIMIT 1").get(tenant.id, conv.waId);
      if (unpaid) getDb().prepare("UPDATE orders SET notes = TRIM(COALESCE(notes, '') || ' [payment proof received ' || datetime('now') || ']'), updated_at = datetime('now') WHERE id = ?").run(unpaid.id);
      ctx.reply({ type: 'text', text: unpaid ? `Thanks! 🙏 We've received your payment proof for order *${unpaid.store_order_name}* and will confirm shortly.` : 'Thanks! 🙏 A member of our team will check this shortly.' });
      for (const s of tenant.settings.notifications?.staffWaIds || []) staffAlert(tenant, String(s).replace(/\D/g, ''), `📎 Customer ${waLabel(conv.waId)} sent a ${event.type}${unpaid ? ` – payment proof for ${unpaid.store_order_name}` : ''}. View it in the dashboard inbox.`, send);
      if (unpaid) emailShop(tenant, `Payment proof for order ${unpaid.store_order_name}`, `📎 Customer ${waLabel(conv.waId)} sent a ${event.type} as payment proof for order ${unpaid.store_order_name}.\nCheck it in the Inbox, then mark the order paid.`, { button: 'Open the Inbox' }).catch(() => {});
    } else if (event.kind === 'text' && event.text) {
      await handleText(ctx, event.text);
    } else {
      ctx.reply(mainMenu(ctx, "I can't read that type of message yet — please type or tap an option."));
    }
  } catch (e) {
    console.error(`[engine] tenant=${tenant.id}`, e);
    alert(`Bot error for ${tenant.id}: ${e.message}`, { key: `engine:${tenant.id}:${e.message}` });
    ctx.reply(mainMenu(ctx, 'Sorry, something went wrong on our side. Please try again in a moment.'));
  }

  // Transparency: tell people on their first message that they're talking to an automated assistant
  if (isFirstMessage && tenant.settings.ai?.disclosure !== false && replies.length) {
    const name = tenant.settings.ai?.assistantName || `${tenant.settings.business.name} assistant`;
    const note = `🤖 _I'm ${name}, an automated assistant${aiAvailable(ctx) ? ' (AI)' : ''}. Type *human* any time to talk to a person._`;
    // one message, not two (every message is billed by Meta), and AFTER the useful part: being helpful first and
    // saying it's an AI right after keeps people engaged (Luo et al., Marketing Science 2019) – still disclosed
    const first = replies.find((m) => ['text', 'buttons', 'list', 'cta', 'flow'].includes(m.type));
    if (first) first.text = `${first.text}\n\n${note}`;
    else replies.unshift({ type: 'text', text: note });
  }
  saveConversation(conv);
  for (const m of replies) {
    try {
      await send(conv.waId, m);
    } catch (e) {
      console.error(`[send] tenant=${tenant.id}`, e.message);
    }
  }
  return replies;
}

/** Which AI engine serves this shop: explicit setting, else Dify if the shop has a Dify app, else direct. */
function aiProvider(ctx) {
  const p = ctx.S.ai?.provider;
  if (p === 'direct') return 'direct';
  const difyReady = ctx.S.dify?.enabled && ctx.S.dify?.apiKey && difyAllowed(ctx.tenant);
  if (p === 'dify') return difyReady ? 'dify' : 'direct';
  return difyReady ? 'dify' : 'direct';
}

/** Is an AI engine configured for this shop (Dify app or direct provider)? */
const hasUnpaidTransfer = (tenantId, waId) => !!getDb().prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND wa_id = ? AND payment_status = 'unpaid' AND payment_method = 'bank_transfer' AND status != 'cancelled' LIMIT 1").get(tenantId, waId);

/**
 * Photo search: "do you have this?" with a photo → matching products. Returns false when it isn't a product photo
 * (or the shop has no catalogue / AI), so the normal "a team member will check this" path runs.
 */
async function photoSearch(ctx, event) {
  if (!event.mediaId || bookingsOnly(ctx) || ctx.S.ai?.photoSearch === false || !visionConfigured() || !aiAvailable(ctx)) return false;
  let seen;
  try {
    const media = await fetchMedia(ctx.tenant, event.mediaId);
    seen = await describeForSearch(ctx.tenant.id, media.body, event.mime || media.mime, { caption: event.caption, shopAbout: ctx.S.ai?.about });
  } catch (e) {
    console.warn(`[photo search] tenant=${ctx.tenant.id}`, e.message);
    return false;
  }
  // a photo of a shopping list: order the items on it
  if (seen.list && !seen.product && !siteCartFor(ctx)) {
    if (event.messageId) {
      try { getDb().prepare("UPDATE messages SET body = json_set(body, '$.text', ?) WHERE tenant_id = ? AND wa_message_id = ? AND direction = 'in'").run(`📷 [shopping list: ${seen.list.replace(/\n/g, ', ')}]`, ctx.tenant.id, event.messageId); } catch {}
    }
    ctx.reply({ type: 'text', text: `📷 I read your list:\n${seen.list.split('\n').slice(0, 15).map((l) => `• ${l}`).join('\n')}` });
    const r = await quickOrder(ctx, seen.list);
    if (r !== false) return true;
    ctx.reply({ type: 'buttons', text: "I couldn't match those to our products. Type what you'd like, or browse.", buttons: [{ id: 'browse', title: '🛍️ Browse' }, { id: 'human', title: '🙋 Ask the team' }] });
    return true;
  }
  if (!seen.product || !seen.query) return false;
  if (event.messageId) {
    try { getDb().prepare("UPDATE messages SET body = json_set(body, '$.text', ?) WHERE tenant_id = ? AND wa_message_id = ? AND direction = 'in'").run(`📷 [photo: ${seen.description || seen.query}]${event.caption ? ' ' + event.caption : ''}`, ctx.tenant.id, event.messageId); } catch {}
  }
  let products = await ctx.store.searchProducts(seen.query, { limit: 6 }).catch(() => []);
  if (!products.length) {
    const short = seen.query.split(/\s+/).slice(0, 2).join(' ');
    if (short !== seen.query) products = await ctx.store.searchProducts(short, { limit: 6 }).catch(() => []);
  }
  if (!products.length) {
    ctx.reply({ type: 'buttons', text: `📷 That looks like *${seen.description || seen.query}*. I couldn't find a match in our shop – tell me a bit more (brand, model or size), or ask our team.`, buttons: [{ id: 'human', title: '🙋 Ask the team' }, { id: 'menu', title: '📋 Menu' }] });
    return true;
  }
  ctx.conv.data.lastList = products.slice(0, 10).map((p) => p.id);
  ctx.reply(productList(ctx, products, `📷 Looks like *${seen.description || seen.query}*. Here's what we have that matches – tap one to see it:`));
  return true;
}

/** Voice note: transcribe it, show the customer what we heard, then answer it like a typed message. */
async function voiceNote(ctx, event) {
  const cantListen = (why) => ctx.reply({ type: 'buttons', text: why || "🎙️ Sorry, I couldn't listen to that voice note. Please type your message, or a team member can help.", buttons: [{ id: 'menu', title: '📋 Menu' }, { id: 'human', title: '🙋 Talk to us' }] });
  if (!event.mediaId || ctx.S.ai?.voiceNotes === false || !voiceConfigured() || !aiAvailable(ctx)) return cantListen("🎙️ Sorry, I can't listen to voice notes here. Please type your message, or a team member can help.");
  let text = '';
  try {
    const media = await fetchMedia(ctx.tenant, event.mediaId);
    text = await transcribe(ctx.tenant.id, media.body, event.mime || media.mime);
  } catch (e) {
    console.warn(`[voice] tenant=${ctx.tenant.id}`, e.message);
    return cantListen(e.tooLong ? '🎙️ That voice note is a bit long for me – could you send a shorter one, or type your question?' : null);
  }
  if (!text) return cantListen("🎙️ I couldn't make out any words in that voice note. Could you type your message, or try again?");
  // keep the transcript with the message, so the inbox, the AI's chat history and reports see what was said
  if (event.messageId) {
    try { getDb().prepare("UPDATE messages SET body = json_set(body, '$.text', ?, '$.transcript', ?) WHERE tenant_id = ? AND wa_message_id = ? AND direction = 'in'").run(`🎙️ ${text}`, text, ctx.tenant.id, event.messageId); } catch {}
  }
  ctx.reply({ type: 'text', text: `🎙️ _"${text.length > 300 ? text.slice(0, 297) + '…' : text}"_` });
  return handleText(ctx, text);
}

function aiAvailable(ctx) {
  const D = ctx.S.dify || {};
  if (aiProvider(ctx) === 'direct') return !!(ctx.S.ai?.enabled !== false && directConfigured());
  return !!(D.enabled && D.apiKey);
}

/** Direct AI mode (OpenRouter / OpenAI-compatible, local knowledge search, in-process store tools). */
const GENERIC_WORDS = new Set(['with', 'from', 'pack', 'pcs', 'size', 'colour', 'color', 'black', 'white', 'blue', 'red', 'green', 'set', 'kit', 'new', 'for', 'the', 'and', 'edition', 'version', 'one', 'two', 'any', 'all', 'our', 'you', 'can', 'get', 'out', 'off', 'per', 'mm']);
// Product names the AI wrote in *bold* / _italics_ (or that appear in its text), resolved to real products.
async function namedProducts(ctx, out, candidates) {
  const said = out.toLowerCase();
  const sig = (t) => String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
  const strong = (title, text) => { const w = sig(title); const hit = w.filter((x) => text.includes(x)).length; return w.length && hit / w.length >= 0.6; };
  const picked = candidates.filter((p) => strong(p.title, said));
  const marked = [...out.matchAll(/[*_]([^*_\n]{4,90})[*_]/g)].map((m) => m[1].trim()).filter((x) => !/view products|menu|cart|checkout|human/i.test(x));
  for (const name of marked.slice(0, 4)) {
    if (picked.some((p) => strong(p.title, name.toLowerCase()) || strong(name, p.title.toLowerCase()))) continue;
    const hit = (await ctx.store.searchProducts(name, { limit: 3 }).catch(() => [])).find((p) => strong(name, p.title.toLowerCase()));
    if (hit && !picked.some((p) => p.id === hit.id)) picked.push(hit);
  }
  return picked.slice(0, 10);
}
/** How many orders this customer has (to tell whether one was really placed during an AI turn). */
const ordersOf = (ctx) => getDb().prepare('SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND wa_id = ?').get(ctx.tenant.id, ctx.conv.waId).n;
/** "Let me know when it's back", "notify me when it's in stock" – a back-in-stock request. */
export const RESTOCK_ASK = /\b(back in stock|in stock again|available again|restock(ed)?|when (it'?s|it is|they'?re|they are|that'?s|this is) back|(let me know|tell me|notify me|message me|email me|text me) (when|if|once) (it|they|that|this|the \w+)\b[^.?!]{0,30}\b(back|in stock|available|arrives?|comes? in))/i;
export const FAKE_ORDER =/\b(your order|order (number |ref(erence)? |no\.? )?\*?#?(WA-?\d+|\d{3,}))\*?\b[^.\n]{0,60}\b(is|has been|was|'s)\s+(now\s+)?(placed|confirmed|submitted|on its way|being prepared|received|booked in)\b|\bi('ve| have) (placed|submitted|put through|confirmed|sent through) (your|the|this) order\b|\border (has been |is )?(placed|confirmed|submitted)\b/i;
/** An order-status answer about one of THEIR orders: the number it cites is theirs, or (no number) they ordered this week. */
function aboutRealOrder(ctx, text) {
  const refs = [...String(text).matchAll(/\b(WA-?\d+|#\d{3,})\b/gi)].map((m) => m[1].toUpperCase().replace(/^#/, '').replace(/^WA(\d)/, 'WA-$1'));
  const d = getDb();
  if (refs.length) return refs.some((r) => d.prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND wa_id = ? AND REPLACE(UPPER(store_order_name), '#', '') = ?").get(ctx.tenant.id, ctx.conv.waId, r));
  return !!d.prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND wa_id = ? AND created_at >= datetime('now', '-7 days')").get(ctx.tenant.id, ctx.conv.waId);
}
/** Says an order WAS placed – not "once your order is placed you'll get…" or "if your order has been confirmed". */
export function claimsOrder(text) {
  const s = String(text || '');
  const m = FAKE_ORDER.exec(s);
  return !!m && !/\b(once|when|after|before|until|as soon as|if|whether)\s+(\S+\s+){0,2}$/i.test(s.slice(Math.max(0, m.index - 30), m.index));
}

/** The AI prepared an action this turn: show the code-built summary with ✅ / ❌ (whatever the model wrote). */
function showPending(ctx) {
  const p = pendingAction(ctx.conv);
  if (!p || p.shown) return false;
  p.shown = true;
  ctx.reply(pendingMessage(p));
  return true;
}
const S_agent = (ctx) => (ctx.S.ai?.mode || ctx.S.dify?.mode) === 'agent';
async function askDirect(ctx, text) {
  saveConversation(ctx.conv); // agent tools read/write the cart in the DB
  const ordersBefore = ordersOf(ctx);
  const cartBefore = JSON.stringify(ctx.conv.cart || []);
  const { answer, products, kbText = '' } = await directTurn(ctx, text);
  const fresh = getConversation(ctx.tenant.id, ctx.conv.waId);
  Object.assign(ctx.conv, { cart: fresh.cart, data: fresh.data, state: fresh.state, humanHandover: fresh.humanHandover });
  if (showPending(ctx)) return true;
  // their name now and then, not in every reply (src/identity.js)
  const out = tameName(toWhatsAppFormatting(answer), ctx.customer?.name, (ctx.conv.data.nameUse ||= {}));
  noteGap(ctx, text, out);
  if (/\[HANDOVER\]/i.test(out)) {
    const said = out.replace(/\[HANDOVER\]/gi, '').replace(/\[CHOICES?:[^\]]*\]/gi, '').trim();
    return aiHandover(ctx, said, text);
  }
  // The tappable list should be the products the AI talked about: those it named (matched against what it was shown,
  // or looked up by the bolded names it wrote), else — only if it pointed to the list — the search results.
  const { text: noShow, show } = extractShow(out, ctx.conv.data?.page?.sections || []);
  const H = (m) => (show && String(ctx.conv.waId).startsWith('web:') ? { ...m, highlight: show } : m);
  const { text: plain, choices: offered } = extractChoices(noShow);
  // Without agent tools the AI can't touch the basket, and with them a change must really have happened: never let
  // "I've removed it" / "I'll update that to 2" stand when the basket is the same – show the real basket
  const aboutBasket = (s) => /\b(cart|basket|subtotal|total)\b/i.test(s) || ctx.conv.cart.some((i) => String(i.baseTitle || i.title).toLowerCase().split(/\s+/).some((w) => w.length >= 4 && s.toLowerCase().includes(w)));
  if ((!S_agent(ctx) || JSON.stringify(ctx.conv.cart || []) === cartBefore) && ctx.conv.cart.length && FAKE_CART_CHANGE.test(plain) && aboutBasket(plain) && !ctx.conv.humanHandover) {
    const sym = ctx.S.business.currencySymbol || '£';
    return ctx.reply({ type: 'buttons', text: `Here's what's in your basket right now 👇\n\n${formatCart(ctx.conv.cart, sym)}\n\n_To change it, type "remove 2" (removes item 2) or "change item 2 to 3"._`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }, { id: 'clear', title: '🗑️ Empty cart' }] });
  }
  // "Your order WA-12 is placed!" with no order made this turn (the model skipped checkout, or isn't allowed to
  // order at all): never let it stand – show the real basket and the real way to order
  if (claimsOrder(plain) && !ctx.conv.humanHandover && ordersOf(ctx) === ordersBefore && !aboutRealOrder(ctx, plain)) {
    const sym = ctx.S.business.currencySymbol || '£';
    if (ctx.conv.cart.length) return ctx.reply({ type: 'buttons', text: `I haven't placed an order yet – here's your basket 👇\n\n${formatCart(ctx.conv.cart, sym)}\n\nTap *Checkout* when you're ready.`, buttons: [{ id: 'checkout', title: '✅ Checkout' }, { id: 'browse', title: '🛍️ Add more' }] });
    return ctx.reply({ type: 'buttons', text: "I haven't placed an order – your basket is empty. Tell me what you'd like, or browse the menu.", buttons: [{ id: 'browse', title: '🛍️ Browse' }, { id: 'human', title: '🙋 Talk to a person' }] });
  }
  if (FAKE_BOOKING.test(plain) && !ctx.conv.humanHandover) {
    // only an offer ("Would you like to book this?") with a real calendar: keep the answer and add a Book now button –
    // they may only have asked a price, so don't jump into the booking flow
    if (bookingsEnabled(ctx.S) && !FAKE_BOOKING.test(plain.replace(OFFER_TO_BOOK, ''))) {
      return ctx.reply(H({ type: 'buttons', text: plain, buttons: [{ id: 'bstart', title: '📅 Book now' }, { id: 'menu', title: 'Not now' }] }));
    }
    // never let a made-up "you're booked" stand: show the real calendar, or take their details for the team
    if (bookingsEnabled(ctx.S)) { ctx.reply({ type: 'text', text: "Let's find you a real time – pick one below. 🙂" }); return bookingAction(ctx, 'bstart'); }
    return appointmentRequest(ctx);
  }
  if (ctx.S.ai?.memory !== false && !/^qa:/.test(ctx.conv.waId)) {
    ctx.conv.data.memTurns = (ctx.conv.data.memTurns || 0) + 1;
    if (ctx.conv.data.memTurns % 4 === 2) extractMemory(ctx.tenant, ctx.conv.waId).then((f) => f?.length && rememberFacts(ctx.tenant.id, ctx.conv.waId, f)).catch(() => {});
  }
  const named = await namedProducts(ctx, plain, products);
  // "I can't see gift vouchers" with search hits for "card" (servo program cards): an unsure answer shows no products
  // unless it named them (live check, Dec 2026)
  const shown = named.length ? named : (/view products/i.test(plain) || S_agent(ctx)) && !isUnsure(plain) ? products : [];
  const say = shown.length ? plain : plain.replace(/\n*\s*Tap \*?View products\*? below(?: to [a-z ]{2,30})?\s*👇?[.!]?/gi, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  if (!shown.length && !ctx.conv.humanHandover && (offersPerson(say) || /\b(check|ask|confirm) (this |that |it )?with (the|our) team\b/i.test(say))) {
    ctx.conv.data.unsureRun = 0;
    const topic = leadTopic(ctx, text);
    return ctx.reply(H({ type: 'buttons', text: say, buttons: [{ id: 'human', title: '🙋 Yes, ask the team' }, { id: `lead:call:${topic}`, title: '📞 Call me back' }, { id: 'menu', title: 'No, thanks' }] }));
  }
  // the model forgot the tap options on a question: ask for them (not when products are shown or a person has taken over)
  const suggested = offered.length || shown.length || ctx.conv.humanHandover || ctx.S.ai?.suggestChoices === false ? offered : await suggestChoices(ctx, say);
  // "Booking | Service | Other" helps nobody; nor does "Yoga class" at a boxing gym, or "Is it £50?" right after "it's £50"
  const known = [kbText, say, text, ctx.S.business?.name, ...menuOptions(ctx.S).map((m) => m?.label), ...products.map((p) => p.title)].join('\n');
  const choices = senselessChoices(suggested) ? [] : groundedChoices(suggested, { answer: say, known, sym: ctx.S.business.currencySymbol || '£' });
  if (shown.length && !ctx.conv.humanHandover) { ctx.conv.data.lastList = shown.slice(0, 10).map((p) => p.id); ctx.reply(H(productList(ctx, shown, say || 'Here are some products you might like:'))); }
  else if (choices.length) ctx.reply(H(choiceButtons(say || 'Which is closest?', choices, leadTopic(ctx, text))));
  else ctx.reply(H({ type: 'text', text: say || "Sorry, I didn't catch that. Type *menu* to see options." }));
  // turn the question into a sale: one real thing to buy or book, now and then (src/promote.js)
  if (!/^qa:/.test(ctx.conv.waId)) {
    const promo = await promoteAfterAnswer(ctx, { text, answer: say, unsure: isUnsure(say), shown: shown.length + choices.length });
    if (promo) ctx.reply(promo);
  }
  // no dead ends: after two answers in a row it wasn't sure about, offer a person (Gartner: 87% want one available)
  // "I can't see sales data, but here are three good picks: …" did help – a list or a longer answer isn't a dead end
  // (Grok round 10: "I'm sorry I couldn't answer that properly" after a useful reply)
  const helped = /\n\s*(?:[-•*]|\d+[.)])\s|£\s?\d/.test(say || '') || String(say || '').length > 260;
  ctx.conv.data.unsureRun = isUnsure(say) && !helped ? (ctx.conv.data.unsureRun || 0) + 1 : 0;
  if (ctx.conv.data.unsureRun >= 2 && !ctx.conv.humanHandover) {
    ctx.conv.data.unsureRun = 0;
    const topic = leadTopic(ctx, text);
    ctx.reply({ type: 'buttons', text: "I'm sorry I couldn't answer that properly. Would you like help from a person?", buttons: [{ id: 'human', title: '🙋 Talk to a person' }, { id: `lead:call:${topic}`, title: '📞 Call me back' }, ticketsOn(ctx.S) ? { id: 'ticket', title: '🎫 Open a ticket' } : { id: `lead:email:${topic}`, title: '📩 Email me' }] });
  }
}

/**
 * One preview answer for demo-engine's preview chat (POST /api/internal/demo-tenants/:id/chat): the shop's own
 * Direct AI turn (same prompt, knowledge index, catalogue and answer guards as the website chat), questions only.
 * Nothing is stored in the inbox and nothing is sent to anyone (no WhatsApp, no staff alerts, no store tools).
 * history: [{ role: 'user'|'assistant', text }]; operatorRules: { sector, notes: [] } (added as operator rules).
 * When the AI is off, over budget or fails: the keyword answer from the knowledge base, else the safe "the team will
 * get back to you" line – never an error. Returns { reply, sources, handover, engine: 'direct'|'keyword'|'fallback' }.
 */
export async function previewReply(tenant, { message, history = [], operatorRules = null } = {}) {
  const text = String(message || '').trim();
  const conv = { tenantId: tenant.id, waId: `preview:${randomUUID().slice(0, 12)}`, cart: [], data: {}, state: 'idle', humanHandover: false };
  const ctx = buildCtx(tenant, conv, { name: null }, async () => {}, []);
  Object.assign(ctx, { preview: true, operatorRules, history: history.map((m) => ({ role: m.role, content: m.text })) });
  const S = tenant.settings;
  if (S.ai?.enabled !== false && directConfigured() && withinLimit(tenant, 'ai')) {
    try {
      const { answer, sources = [] } = await directTurn(ctx, text);
      const out = toWhatsAppFormatting(answer);
      const marked = /\[HANDOVER\]/i.test(out);
      const { text: noShow } = extractShow(out.replace(/\[HANDOVER\]/gi, ''));
      const { text: plain } = extractChoices(noShow);
      const say = plain.replace(/\n*\s*Tap \*?View products\*? below(?: to [a-z ]{2,30})?\s*👇?[.!]?/gi, ' ').replace(/[ \t]{2,}/g, ' ').trim();
      const seen = new Set();
      const src = sources.filter((x) => { const k = `${x.doc}|${x.url}`; if (!x.doc || seen.has(k)) return false; seen.add(k); return true; }).slice(0, 5);
      if (say) return { reply: say, sources: src, handover: marked || offersPerson(say), engine: 'direct' };
      if (marked) return { reply: `I'll pass this to the ${S.business.name} team – they'll get back to you.`, sources: src, handover: true, engine: 'direct' };
    } catch (e) {
      console.warn(`[preview chat] tenant=${tenant.id}`, e.message);
    }
  }
  const kb = searchKnowledge(tenant.id, text, { limit: 1 });
  if (kb.length) return { reply: keywordAnswerText(kb[0]), sources: [{ doc: kb[0].doc, url: kb[0].url || null }], handover: false, engine: 'keyword' };
  return { reply: `I'm not sure about that one – the ${S.business.name} team will get back to you.`, sources: [], handover: true, engine: 'fallback' };
}

/** Tell the shop owner (once a day per kind) that a plan limit was reached. */
function ownerNotice(tenant, kind, send, { monthly = false } = {}) {
  const key = `notice:${tenant.id}:${kind}:${new Date().toISOString().slice(0, monthly ? 7 : 10)}`;
  if (getDb().prepare('SELECT 1 FROM kv WHERE key = ?').get(key)) return;
  getDb().prepare('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run(key, '1');
  const text = kind === 'ai80' ? `ℹ️ ${tenant.settings.business.name}: 80% of this month's AI budget is used. When it runs out the bot keeps answering with keyword search. Buy a top-up or upgrade on the Billing tab.` : kind === 'ai' ? `⚠️ ${tenant.settings.business.name}: this month's AI budget is used up – the bot now answers with keyword search and product search only (customers still get replies). Buy a top-up or upgrade on the Billing tab.` : `⚠️ ${tenant.settings.business.name}: this month's message limit is reached – new chats are handed to your team instead of the bot. Upgrade on the Billing tab.`;
  for (const s of tenant.settings.notifications?.staffWaIds || []) staffAlert(tenant, String(s).replace(/\D/g, ''), text, send);
  emailShop(tenant, kind === 'ai80' ? 'Your AI budget is 80% used' : kind === 'ai' ? 'Your AI budget is used up' : 'Your monthly message limit is reached', text, { button: 'Open Billing' }).catch(() => {});
  alert(`Plan limit (${kind}) reached for ${tenant.id}`, { key: `limit:${tenant.id}:${kind}` });
}

function buildCtx(tenant, conv, customer, send, replies) {
  const ctx = {
    tenant,
    S: tenant.settings,
    store: getStore(tenant),
    conv,
    customer,
    rawSend: send,
    reply: (m) => replies.push(m),
  };
  ctx.runAction = (id) => handleAction(ctx, id);
  ctx.handover = (text) => handover(ctx, text);
  ctx.schedule = (kind, payload, minutes) => schedule(tenant.id, kind, payload, minutes);
  ctx.showProducts = async (ids, text) => {
    const products = (await Promise.all(ids.slice(0, 10).map((id) => ctx.store.getProduct(id).catch(() => null)))).filter(Boolean);
    if (!products.length) return showCategories(ctx);
    ctx.reply(productList(ctx, products, text || 'Tap a product to see details 👇'));
  };
  return ctx;
}

/** Continue a flow after a delay step (called by the scheduler). */
export async function resumeFlow(tenant, { waId, flowId, step }, send) {
  const flow = getFlow(tenant.id, flowId);
  if (!flow || !flow.active) return [];
  const conv = getConversation(tenant.id, waId);
  if (conv.humanHandover) return [];
  const customer = upsertCustomer(tenant.id, waId);
  const replies = [];
  const ctx = buildCtx(tenant, conv, customer, send, replies);
  await runFlow(ctx, flow, step);
  saveConversation(conv);
  for (const m of replies) await send(waId, m).catch((e) => console.warn('[flow resume]', e.message));
  return replies;
}

// Exported for tests / tools
export { mainMenu, formatCart };
