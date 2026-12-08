import { config } from '../config.js';
import { getDb } from '../db.js';
import { bumpUsage } from '../tenants.js';
import { trackMessage } from '../tracking.js';
import { sendingTenant } from '../sharedNumber.js';
import { maskCardNumbers } from '../safety.js';

const clip = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/**
 * Normalised outbound message shapes (what the bot engine produces):
 *  { type:'text', text }
 *  { type:'buttons', text, buttons:[{id,title}] (max 3), header?, footer? }
 *  { type:'list', text, button, sections:[{title, rows:[{id,title,description}]}], header?, footer? }
 *  { type:'image', url, caption }
 *  { type:'cta', text, buttonText, url }
 *  { type:'template', name, language, components }
 */
/*
 * WhatsApp usernames (2026): a customer who uses a username may reach us with no phone number – only a
 * business-scoped user ID (BSUID, e.g. "GB.13491208655302741918") in messages[].from_user_id / contacts[].user_id.
 * Such a customer's waId IS that BSUID; replies go to it in the `recipient` field instead of `to`.
 */
export const isPhoneId = (id) => /^\d{6,16}$/.test(String(id || ''));
export const isBsuid = (id) => !!id && !String(id).startsWith('web:') && !isPhoneId(id) && /^[A-Za-z]{2}\.[A-Za-z0-9]+$/.test(String(id));
/** How to name a chat in alerts: "+447700900123", "a website visitor", or "a WhatsApp user (username, no number shared)". */
export const waLabel = (id, { web = 'a website visitor' } = {}) => (String(id || '').startsWith('web:') ? web : isPhoneId(id) ? `+${id}` : 'a WhatsApp user (username, no number shared)');
/** The customer's phone number when we have one (never a BSUID or a website session). */
export const waPhone = (id) => (isPhoneId(id) ? `+${id}` : null);

export function toGraphPayload(to, msg) {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', ...(isBsuid(to) ? { recipient: to } : { to }) };
  switch (msg.type) {
    case 'text':
      return { ...base, type: 'text', text: { preview_url: true, body: clip(msg.text, 4096) } };
    case 'image':
      return { ...base, type: 'image', image: { link: msg.url, caption: clip(msg.caption, 1024) } };
    case 'document':
      return { ...base, type: 'document', document: { link: msg.url, filename: clip(msg.filename || 'menu.pdf', 120), ...(msg.caption ? { caption: clip(msg.caption, 1024) } : {}) } };
    case 'catalog': // opens the shop's WhatsApp catalogue (Meta Commerce Manager, linked to this number)
      return {
        ...base,
        type: 'interactive',
        interactive: { type: 'catalog_message', body: { text: clip(msg.text, 1024) }, action: { name: 'catalog_message', ...(msg.thumbnail ? { parameters: { thumbnail_product_retailer_id: msg.thumbnail } } : {}) } },
      };
    case 'product_list': // WhatsApp product cards from the catalogue (max 30 items, 10 sections)
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'product_list',
          header: { type: 'text', text: clip(msg.header || 'Our products', 60) },
          body: { text: clip(msg.text, 1024) },
          action: { catalog_id: String(msg.catalogId), sections: msg.sections.slice(0, 10).map((s) => ({ title: clip(s.title || 'Products', 24), product_items: s.items.slice(0, 30).map((id) => ({ product_retailer_id: String(id) })) })) },
        },
      };
    case 'buttons':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'button',
          ...(msg.headerImage ? { header: { type: 'image', image: { link: msg.headerImage } } } : msg.header ? { header: { type: 'text', text: clip(msg.header, 60) } } : {}),
          body: { text: clip(msg.text, 1024) },
          ...(msg.footer ? { footer: { text: clip(msg.footer, 60) } } : {}),
          action: { buttons: msg.buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: clip(b.id, 256), title: clip(b.title, 20) } })) },
        },
      };
    case 'list': {
      let budget = 10; // WhatsApp allows max 10 rows across all sections
      const sections = msg.sections
        .map((s) => {
          const rows = s.rows.slice(0, budget);
          budget -= rows.length;
          return {
            title: clip(s.title || 'Options', 24),
            rows: rows.map((r) => ({ id: clip(r.id, 200), title: clip(r.title, 24), ...(r.description ? { description: clip(r.description, 72) } : {}) })),
          };
        })
        .filter((s) => s.rows.length);
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'list',
          ...(msg.header ? { header: { type: 'text', text: clip(msg.header, 60) } } : {}),
          body: { text: clip(msg.text, 4096) },
          ...(msg.footer ? { footer: { text: clip(msg.footer, 60) } } : {}),
          action: { button: clip(msg.button || 'View', 20), sections },
        },
      };
    }
    case 'cta':
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: clip(msg.text, 1024) },
          action: { name: 'cta_url', parameters: { display_text: clip(msg.buttonText || 'Open', 20), url: msg.url } },
        },
      };
    case 'flow': // WhatsApp Flows form (built in Meta's Flow builder)
      return {
        ...base,
        type: 'interactive',
        interactive: {
          type: 'flow',
          body: { text: clip(msg.text, 1024) },
          action: { name: 'flow', parameters: { flow_message_version: '3', flow_token: msg.token, flow_id: String(msg.flowId), flow_cta: clip(msg.cta || 'Open form', 20), flow_action: 'navigate', ...(msg.screen ? { flow_action_payload: { screen: msg.screen, ...(msg.data ? { data: msg.data } : {}) } } : {}) } },
        },
      };
    case 'template':
      return { ...base, type: 'template', template: { name: msg.name, language: { code: msg.language || 'en_GB' }, ...(msg.components ? { components: msg.components } : {}) } };
    default:
      throw new Error(`Unknown message type ${msg.type}`);
  }
}

/** Plain-text rendering of a normalised message (used for logs, the simulator and fallbacks). */
export function toPlainText(msg) {
  switch (msg.type) {
    case 'text': return msg.text;
    case 'image': return `[image] ${msg.url}\n${msg.caption || ''}`.trim();
    case 'document': return `[file] ${msg.filename || ''} ${msg.url}\n${msg.caption || ''}`.trim();
    case 'catalog': return `${msg.text}\n[ View catalogue ]`;
    case 'product_list': return `${msg.text}\n${msg.sections.flatMap((s) => s.items).map((id) => `• [product ${id}]`).join('\n')}`;
    case 'buttons': return `${msg.text}\n${msg.buttons.map((b) => `[ ${b.title} ]`).join(' ')}`;
    case 'list': return `${msg.text}\n${msg.sections.flatMap((s) => s.rows.map((r) => `• ${r.title}${r.description ? ' — ' + r.description : ''}`)).join('\n')}`;
    case 'cta': return `${msg.text}\n${msg.buttonText}: ${msg.url}`;
    case 'template': return `[template ${msg.name}]`;
    case 'flow': return `${msg.text}\n[ ${msg.cta || 'Open form'} ]`;
    default: return JSON.stringify(msg);
  }
}

export function logMessage(tenantId, waId, direction, msg, waMessageId = null, { processed = 1, source = null } = {}) {
  try {
    getDb()
      .prepare('INSERT INTO messages (tenant_id, wa_id, direction, type, body, wa_message_id, processed, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tenantId, waId, direction, msg.type, direction === 'in' ? maskCardNumbers(JSON.stringify(msg)) : JSON.stringify(msg), waMessageId, processed, source); // card numbers never stored (src/safety.js)
    return true;
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return false; // duplicate inbound webhook delivery
    throw e;
  }
}

/**
 * The ID used in /<id>/messages-style paths. Today that is the phone number ID (Meta's Coexistence guide keeps using
 * it). Kept in ONE place so a future switch (e.g. to a WhatsApp account / WAAC ID, which Meta doesn't return yet) is a
 * one-line change: set whatsapp.senderIdOverride or edit this function.
 */
export const senderId = (W = {}) => W.senderIdOverride || W.phoneNumberId;

export async function graphPost(tenant, pathPart, body) {
  const { accessToken } = tenant.settings.whatsapp;
  const res = await fetch(`https://graph.facebook.com/${config.graphVersion}/${pathPart}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`WhatsApp API ${res.status}: ${data?.error?.message || 'unknown error'}`);
    err.code = data?.error?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Create a sender for a tenant. In simulator mode (sink provided) messages are captured instead of sent.
 */
// logAs: send through this business's number but record the message for another (a demo on the platform number)
export function createSender(tenant, { sink, logAs } = {}) {
  const owner = logAs || tenant;
  return async function send(to, msg) {
    if (!String(to).startsWith('qa:')) msg = trackMessage(owner, to, msg);
    logMessage(owner.id, to, 'out', msg);
    bumpUsage(owner.id, 'outbound');
    if (sink) {
      sink.push(msg);
      return { simulated: true };
    }
    if (String(to).startsWith('web:')) return { web: true }; // website chat visitor: delivered by the widget's polling
    const wire = sendingTenant(tenant); // a shop on a shared number sends from its host's number (src/sharedNumber.js)
    const { phoneNumberId, accessToken } = wire.settings.whatsapp;
    if (!phoneNumberId || !accessToken) throw new Error('WhatsApp is not configured for this tenant');
    try {
      return await graphPost(wire, `${senderId(wire.settings.whatsapp)}/messages`, toGraphPayload(to, msg));
    } catch (e) {
      // Some accounts don't support cta_url / images from certain hosts – fall back to plain text.
      if (msg.type !== 'text' && msg.type !== 'template' && e.status === 400) {
        return graphPost(wire, `${senderId(wire.settings.whatsapp)}/messages`, toGraphPayload(to, { type: 'text', text: toPlainText(msg) }));
      }
      throw e;
    }
  };
}

/** Mark as read and show "typing…" until our reply arrives (Cloud API typing indicator). */
export async function markRead(tenant, messageId, { typing = true } = {}) {
  tenant = sendingTenant(tenant);
  const { phoneNumberId, accessToken } = tenant.settings.whatsapp;
  if (!phoneNumberId || !accessToken || !messageId) return;
  await graphPost(tenant, `${senderId(tenant.settings.whatsapp)}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: messageId, ...(typing ? { typing_indicator: { type: 'text' } } : {}) }).catch(() => {});
}

// ---------- 24-hour customer service window ----------
// Free-form messages only reach a customer within 24h of their last message to us; outside it only approved templates work.
export function inServiceWindow(tenantId, waId) {
  const r = getDb().prepare("SELECT last_inbound_at > datetime('now', '-23 hours', '-50 minutes') AS ok FROM customers WHERE tenant_id = ? AND wa_id = ?").get(tenantId, waId);
  return !!r?.ok;
}

/**
 * Send a notification: the free-form message inside the 24h window, otherwise the fallback template (if configured).
 * fallback = { name, language?, params: [..] }. Returns 'sent' | 'template' | 'outside_window'.
 */
export async function notify(tenant, waId, msg, fallback, send = createSender(tenant)) {
  if (inServiceWindow(tenant.id, waId)) {
    await send(waId, msg);
    return 'sent';
  }
  if (fallback?.name) {
    await send(waId, { type: 'template', name: fallback.name, language: fallback.language || 'en_GB', components: fallback.params?.length ? [{ type: 'body', parameters: fallback.params.map((t) => ({ type: 'text', text: String(t ?? '-').slice(0, 1000) || '-' })) }] : undefined });
    return 'template';
  }
  return 'outside_window';
}

/** Download inbound media (images, documents, voice notes) from Meta. */
export async function fetchMedia(tenant, mediaId) {
  const { accessToken } = tenant.settings.whatsapp;
  const meta = await fetch(`https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  if (!meta.url) throw new Error(meta.error?.message || 'media not found');
  const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`media download ${res.status}`);
  return { mime: meta.mime_type || res.headers.get('content-type') || 'application/octet-stream', body: Buffer.from(await res.arrayBuffer()) };
}

/** Convert a Cloud API inbound message into a normalised event the engine understands. */
export function parseInbound(m) {
  const base = { waId: m.from || m.from_user_id, ...(m.from_user_id ? { userId: m.from_user_id } : {}), messageId: m.id, timestamp: Number(m.timestamp) };
  // Click-to-WhatsApp ads / post links attach a referral object to the first message
  if (m.referral) base.referral = { source_id: m.referral.source_id, source_type: m.referral.source_type, source_url: m.referral.source_url, headline: m.referral.headline, ctwa_clid: m.referral.ctwa_clid };
  switch (m.type) {
    case 'text':
      return { ...base, kind: 'text', text: m.text?.body || '' };
    case 'interactive': {
      const r = m.interactive?.button_reply || m.interactive?.list_reply;
      if (m.interactive?.type === 'nfm_reply') {
        let response = {};
        try { response = JSON.parse(m.interactive.nfm_reply?.response_json || '{}'); } catch {}
        return { ...base, kind: 'form', response, text: '[form submitted]' };
      }
      return { ...base, kind: 'action', id: r?.id || '', text: r?.title || '' };
    }
    case 'button': // quick-reply button on a template
      return { ...base, kind: 'action', id: m.button?.payload || '', text: m.button?.text || '' };
    case 'location':
      return { ...base, kind: 'location', location: m.location, text: [m.location?.name, m.location?.address].filter(Boolean).join(', ') || `${m.location?.latitude},${m.location?.longitude}` };
    case 'order': // native WhatsApp catalog cart (if the tenant uses a Meta catalog)
      return { ...base, kind: 'native_order', order: m.order, text: m.order?.text || '[cart]' };
    case 'image':
    case 'document':
    case 'video':
    case 'audio': {
      const media = m[m.type] || {};
      return { ...base, kind: 'media', type: m.type, mediaId: media.id, mime: media.mime_type, caption: media.caption || '', voice: !!media.voice, text: media.caption || `[${m.type}]` };
    }
    case 'reaction':
    case 'sticker':
    case 'system':
    case 'ephemeral':
      return { ...base, kind: 'ignore', type: m.type };
    default:
      return { ...base, kind: 'unsupported', type: m.type };
  }
}
