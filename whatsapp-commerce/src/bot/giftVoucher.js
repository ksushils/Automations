/*
 * Selling a gift voucher in the chat, start to finish:
 *   amount (a preset, any amount in the shop's range) or one of the shop's experiences
 *   → who it's for → a personal message → who it's from → (website chat) an email for the voucher
 *   → summary → pay (Stripe, the shop's payment link, bank transfer, or the team sends a link)
 *   → paid: the GIFT-XXXXXX code and a printable voucher page (src/rewards.js deliverVoucher).
 * Actions: gv:start | gv:kind:amount|exp | gv:amt:<n> | gv:own | gv:exp:<i> | gv:skip | gv:pay | gv:edit | gv:cancel
 * (the old gv:<n> still works). States: gv_amount, gv_to, gv_msg, gv_from, gv_email.
 */
import { config as appConfig } from '../config.js';
import { getDb } from '../db.js';
import { createCheckoutSession } from '../payments/stripe.js';
import { tellTeam } from '../extras.js';
import { waLabel } from '../whatsapp/cloudApi.js';
import { voucherSettings, voucherPayWay, voucherPayLink, createVoucher, voucherLabel, voucherMoney } from '../rewards.js';

export const VOUCHER_STATES = ['gv_amount', 'gv_to', 'gv_msg', 'gv_from', 'gv_email'];
// "I'd like to buy a gift voucher", "do you do gift cards?", "voucher for my dad's birthday" – not "I have a voucher code"
export const VOUCHER_INTENT = /\b(buy|buying|purchase|get|order|send|want|like|looking for|need|do you (do|sell|have|offer)|can i (get|buy)|how (do|can) i (get|buy))\b[^.?!]{0,40}\b(gift ?(voucher|card|certificate)s?|e-?vouchers?|vouchers?)\b|\b(gift ?(voucher|card|certificate)|voucher)s? (for|as a (gift|present))\b/i;
export const VOUCHER_WORDS = /^(gift ?(voucher|card|certificate)s?|buy a (gift )?(voucher|gift card)|vouchers?|e-?vouchers?|🎁 ?gift vouchers?)$/i;
const REDEEM = /\b(have|got|use|using|redeem|apply|enter|my) (a |an |the |my )?(gift ?)?(voucher|card) ?(code)?\b|\bvoucher code\b/i;

export const wantsVoucher = (S, text) => !!voucherSettings(S) && (VOUCHER_WORDS.test(String(text).trim()) || (VOUCHER_INTENT.test(text) && !REDEEM.test(text)));

const sym = (ctx) => ctx.S.business?.currencySymbol || '£';
const amt = (ctx, n) => voucherMoney(sym(ctx), n);
const isWeb = (ctx) => String(ctx.conv.waId).startsWith('web:');
const skip = [{ id: 'gv:skip', title: '➡️ Skip' }];
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export function startVoucher(ctx, intro = '') {
  const V = voucherSettings(ctx.S);
  if (!V) return false;
  ctx.conv.data.gv = {};
  ctx.conv.state = 'idle';
  const shop = ctx.S.business?.name || 'us';
  if (V.experiences.length && (V.amounts.length || V.own)) {
    ctx.reply({ type: 'buttons', text: `${intro ? `${intro}\n\n` : ''}🎁 Lovely – a gift voucher for ${shop}. Would you like a set amount they can spend on anything, or a particular experience?`, buttons: [{ id: 'gv:kind:amount', title: '💷 An amount' }, { id: 'gv:kind:exp', title: '✨ An experience' }] });
    return true;
  }
  if (V.experiences.length) { askExperience(ctx, intro); return true; }
  askAmount(ctx, intro);
  return true;
}

function askAmount(ctx, intro = '') {
  const V = voucherSettings(ctx.S);
  const G = (ctx.conv.data.gv ||= {});
  G.kind = 'amount';
  const range = V.own ? ` – or type any amount from ${amt(ctx, V.min)} to ${amt(ctx, V.max)}` : '';
  const text = `${intro ? `${intro}\n\n` : ''}🎁 How much would you like to put on the voucher?${range}`;
  ctx.conv.state = V.own ? 'gv_amount' : 'idle';
  const opts = V.amounts.map((a) => ({ id: `gv:amt:${a}`, title: amt(ctx, a) }));
  if (!opts.length) return ctx.reply({ type: 'text', text });
  return ctx.reply({ type: 'buttons', text, buttons: opts });
}

function askExperience(ctx, intro = '') {
  const V = voucherSettings(ctx.S);
  const G = (ctx.conv.data.gv ||= {});
  G.kind = 'experience';
  ctx.conv.state = 'idle';
  return ctx.reply({ type: 'list', text: `${intro ? `${intro}\n\n` : ''}✨ Which experience would you like to give?`, button: 'Choose', sections: [{ title: 'Experiences', rows: [
    ...V.experiences.map((e, i) => ({ id: `gv:exp:${i}`, title: e.name.slice(0, 24), description: `${amt(ctx, e.price)}${e.description ? ` · ${e.description}` : ''}`.slice(0, 72) })),
    ...(V.amounts.length || V.own ? [{ id: 'gv:kind:amount', title: '💷 An amount instead', description: 'They choose what to spend it on' }] : []),
  ] }] });
}

function askTo(ctx) {
  ctx.conv.state = 'gv_to';
  return ctx.reply({ type: 'buttons', text: "Who's it for? Type their name and I'll put it on the voucher.", buttons: skip });
}
function askMsg(ctx) {
  ctx.conv.state = 'gv_msg';
  return ctx.reply({ type: 'buttons', text: 'Would you like a short personal message on it? For example: _Happy birthday – enjoy every minute!_', buttons: skip });
}
function askFrom(ctx) {
  const G = ctx.conv.data.gv;
  const first = clean(ctx.conv.data.login?.name || ctx.customer?.name, 40).split(' ')[0];
  G.knownName = first || undefined;
  ctx.conv.state = 'gv_from';
  return ctx.reply({ type: 'buttons', text: "And who's it from? Type the name(s) as they should appear on the voucher.", buttons: [...(first ? [{ id: 'gv:from', title: `✍️ From ${first}`.slice(0, 20) }] : []), ...skip] });
}
function askEmail(ctx) {
  const G = ctx.conv.data.gv;
  const known = ctx.customer?.email || ctx.conv.data.login?.email;
  if (!isWeb(ctx) || G.email || G.askedEmail) return summary(ctx);
  if (known && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(known)) { G.email = String(known).slice(0, 120); return summary(ctx); }
  ctx.conv.state = 'gv_email';
  return ctx.reply({ type: 'buttons', text: "What email should we send the voucher to? That way you'll have it even if you close this chat.", buttons: skip });
}

function summary(ctx) {
  const G = ctx.conv.data.gv;
  const V = voucherSettings(ctx.S);
  ctx.conv.state = 'idle';
  const what = G.kind === 'experience' ? `*${G.title}* (${amt(ctx, G.value)})` : `*${amt(ctx, G.value)}* to spend on anything`;
  const lines = [
    `🎁 *Your gift voucher*`,
    `Voucher: ${what}`,
    G.recipient ? `For: ${G.recipient}` : null,
    G.sender ? `From: ${G.sender}` : null,
    G.message ? `Message: _${G.message}_` : null,
    G.email ? `Sent to: ${G.email}` : null,
    `Valid for ${V.months} months from today.`,
    V.terms ? `_${V.terms}_` : null,
  ].filter(Boolean);
  return ctx.reply({ type: 'buttons', text: lines.join('\n'), buttons: [{ id: 'gv:pay', title: `✅ Pay ${amt(ctx, G.value)}`.slice(0, 20) }, { id: 'gv:edit', title: '✏️ Start again' }, { id: 'gv:cancel', title: 'Cancel' }] });
}

function setValue(ctx, value, title = null) {
  const G = (ctx.conv.data.gv ||= {});
  G.value = Math.round(Number(value) * 100) / 100;
  if (title) { G.kind = 'experience'; G.title = title; } else { G.kind = 'amount'; delete G.title; }
  return askTo(ctx);
}

async function pay(ctx) {
  const G = ctx.conv.data.gv;
  const V = voucherSettings(ctx.S);
  if (!V || !(G?.value > 0)) return startVoucher(ctx) || ctx.reply({ type: 'text', text: 'Sorry, gift vouchers aren\'t available right now.' });
  const way = voucherPayWay(ctx.S);
  const v = createVoucher(ctx.tenant.id, ctx.conv.waId, G.value, { kind: G.kind, title: G.title, recipient: G.recipient, sender: G.sender, message: G.message, email: G.email, months: V.months, payMethod: way });
  delete ctx.conv.data.gv;
  ctx.conv.state = 'idle';
  const label = voucherLabel(ctx.S, { ...v, kind: G.kind, title: G.title });
  const who = G.sender || waLabel(ctx.conv.waId, { web: 'Website visitor' });
  const details = `${label}${G.recipient ? ` for ${G.recipient}` : ''} · ordered by ${who}${G.email ? ` (${G.email})` : ''}`;
  if (way === 'stripe') {
    try {
      const stripe = ctx.S.payments.stripe;
      const s = await createCheckoutSession({ secretKey: stripe.secretKey, amount: G.value, currency: ctx.S.business.currency || 'GBP', orderRef: v.code, description: `Gift voucher – ${ctx.S.business.name}`.slice(0, 200), successUrl: `${appConfig.publicUrl}/paid`, cancelUrl: `${appConfig.publicUrl}/paid`, metadata: { tenant_id: ctx.tenant.id, voucher_id: String(v.id) } });
      getDb().prepare('UPDATE gift_vouchers SET stripe_session_id = ? WHERE id = ?').run(s.id, v.id);
      return ctx.reply({ type: 'cta', text: `🎁 ${label}. Pay securely by card below – your voucher arrives here the moment it's paid.`, buttonText: 'Pay now', url: s.url });
    } catch (e) {
      console.warn('[voucher]', e.message);
      // card payment is down: the team takes it from here rather than losing the sale
    }
  }
  if (way === 'link') {
    tellTeam(ctx.tenant, `🎁 Gift voucher waiting for payment – ${v.code}`, `${details}\nSent your payment link. When the money arrives, open Orders → Gift vouchers and tap Mark paid – the code goes to the customer.`, ctx.rawSend);
    return ctx.reply({ type: 'cta', text: `🎁 ${label} – reference *${v.code}*.\nPay with the link below. As soon as we see your payment, your voucher arrives here.`, buttonText: 'Pay now', url: voucherPayLink(ctx.S, v) });
  }
  if (way === 'bank') {
    tellTeam(ctx.tenant, `🎁 Gift voucher waiting for payment – ${v.code}`, `${details}\nPaying by bank transfer, reference ${v.code}. When it arrives, open Orders → Gift vouchers and tap Mark paid.`, ctx.rawSend);
    return ctx.reply({ type: 'text', text: `🎁 ${label}.\n\nPlease transfer *${amt(ctx, G.value)}* to:\n${String(ctx.S.ordering.bankDetails).slice(0, 400)}\nReference: *${v.code}*\n\nYour voucher arrives here as soon as the payment is in.` });
  }
  tellTeam(ctx.tenant, `🎁 Gift voucher to take payment for – ${v.code}`, `${details}\nPlease send the customer a payment link for ${amt(ctx, G.value)} in the chat. When it's paid, open Orders → Gift vouchers and tap Mark paid – the code goes to the customer.`, ctx.rawSend);
  return ctx.reply({ type: 'text', text: `🎁 Thank you! Your ${label} is reserved – reference *${v.code}*.\nOur team will send you a secure payment link here shortly${G.email ? ' (and by email)' : ''}, and your voucher arrives as soon as it's paid.` });
}

export async function voucherAction(ctx, arg) {
  const [cmd, val] = String(arg || 'start').split(':');
  const V = voucherSettings(ctx.S);
  if (!V && cmd !== 'cancel') return ctx.reply({ type: 'text', text: 'Sorry, gift vouchers aren\'t available in the chat right now.' });
  const G = (ctx.conv.data.gv ||= {});
  if (/^\d+(\.\d+)?$/.test(cmd)) return voucherAction(ctx, `amt:${cmd}`); // the old gv:25 buttons
  switch (cmd) {
    case 'start': case 'edit': return startVoucher(ctx);
    case 'kind': return val === 'exp' ? askExperience(ctx) : askAmount(ctx);
    case 'own': return askAmount(ctx);
    case 'amt': {
      const n = Number(val);
      if (!V.amounts.includes(n) && !(V.own && n >= V.min && n <= V.max)) return askAmount(ctx);
      return setValue(ctx, n);
    }
    case 'exp': {
      const e = V.experiences[Number(val)];
      return e ? setValue(ctx, e.price, e.name) : askExperience(ctx);
    }
    case 'skip': {
      const st = ctx.conv.state;
      if (st === 'gv_to') return askMsg(ctx);
      if (st === 'gv_msg') return askFrom(ctx);
      if (st === 'gv_from') { G.askedFrom = true; return askEmail(ctx); }
      if (st === 'gv_email') { G.askedEmail = true; return summary(ctx); }
      return G.value ? summary(ctx) : startVoucher(ctx);
    }
    case 'from': if (ctx.conv.state !== 'gv_from') return G.value ? summary(ctx) : startVoucher(ctx); G.sender = G.knownName; G.askedFrom = true; return askEmail(ctx);
    case 'pay': return pay(ctx);
    case 'cancel': delete ctx.conv.data.gv; ctx.conv.state = 'idle'; return ctx.reply({ type: 'buttons', text: 'No problem – the voucher is cancelled. Anything else I can help with?', buttons: [{ id: 'menu', title: '🏠 Menu' }] });
    default: return startVoucher(ctx);
  }
}

/** Typed while in a voucher step. */
export function voucherText(ctx, text) {
  const V = voucherSettings(ctx.S);
  const G = (ctx.conv.data.gv ||= {});
  const st = ctx.conv.state;
  if (!V) { ctx.conv.state = 'idle'; return false; }
  if (st === 'gv_amount') {
    const m = String(text).replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
    const n = m ? Number(m[1]) : NaN;
    if (!(n >= V.min && n <= V.max)) return ctx.reply({ type: 'buttons', text: `Please type an amount from ${amt(ctx, V.min)} to ${amt(ctx, V.max)} – for example *${amt(ctx, V.amounts[1] || V.min)}*.`, buttons: [{ id: 'gv:cancel', title: 'Cancel' }] });
    return setValue(ctx, n);
  }
  if (st === 'gv_to') { G.recipient = clean(text, 40); return askMsg(ctx); }
  if (st === 'gv_msg') { G.message = clean(text, 200); return askFrom(ctx); }
  if (st === 'gv_from') { G.sender = clean(text, 40); G.askedFrom = true; return askEmail(ctx); }
  if (st === 'gv_email') {
    const e = String(text).trim().match(/[^@\s]+@[^@\s]+\.[^@\s]+/)?.[0];
    if (!e) return ctx.reply({ type: 'buttons', text: "That doesn't look like an email address – please type it again, or tap Skip.", buttons: skip });
    G.email = e.slice(0, 120);
    return summary(ctx);
  }
  return false;
}
