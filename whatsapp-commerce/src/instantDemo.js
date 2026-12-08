import express from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { createTenant, getTenant, listTenants, updateTenantSettings, deleteTenant, rotateKeys } from './tenants.js';
import { addTextDoc, detectWebsite, siteBase, importUrl, sitemapPages, listDocs, rankPaths, lastResortPaths, pageLinks, safeFetch, importMenuFiles } from './knowledge.js';
import { chatCompletion, directConfigured } from './ai/direct.js';
import { randomToken } from './crypto.js';
import { rateLimit } from './routes/web.js';
import { demoPhoneLink, forgetDemo } from './demoHost.js';

/*
 * "Your assistant in 60 seconds": a visitor types their website on our homepage, we read a dozen of its pages
 * (and connect the catalogue if it's a Shopify shop), and they chat with THEIR assistant straight away.
 * The demo is a short-lived shop (settings.demo) deleted after DEMO_HOURS unless they sign up, which keeps it.
 */
export const DEMO_HOURS = 48;
const MAX_PAGES = 24; // Phase 2: deeper first read (was 14), still inside the 40-second reading window
const DAILY_CAP = Number(process.env.INSTANT_DEMO_DAILY || 150);
export const DEMO_MESSAGE_CAP = 60;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kvGet = (k) => getDb().prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value;
const kvSet = (k, v) => getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, typeof v === 'string' ? v : JSON.stringify(v));
const state = (token) => { try { return JSON.parse(kvGet(`idemo_state:${token}`) || 'null'); } catch { return null; } };
const setState = (token, patch) => kvSet(`idemo_state:${token}`, { ...(state(token) || {}), ...patch });

export const isDemo = (t) => !!t?.settings?.demo?.expiresAt;
export function demoTenantForToken(token) {
  const id = /^[A-Za-z0-9_-]{16,64}$/.test(String(token || '')) ? kvGet(`idemo:${token}`) : null;
  const t = id && getTenant(id);
  return t && isDemo(t) ? t : null;
}

// pages customers never ask about (or that aren't for customers): legal, jobs, investors, test pages
export const SKIP = /\/(cart|basket|checkout|(my-)?account|login|register|search|wp-admin|wp-login|feed|tag|author|cookie[\w-]*|privacy[\w-]*|gdpr|careers?|jobs?|vacanc(y|ies)|recruitment|join-(our|the)-team|work-with-us|investors?|investor-relations|acquisitions?|test(-?form|-?page)?|sample-page|hello-world|sitemap|accessibility|modern-slavery[\w-]*)(\.(?:html?|php|aspx?))?(\/|$)|\.(pdf|jpe?g|png|gif|zip|xml)$/i;

/**
 * The trade template's sample booking services, kept only when the site's own text names them (every word that isn't
 * a generic one like "session" or "appointment"). None left → one plain "Appointment", so the demo never offers a
 * service the business doesn't have.
 */
const SERVICE_GENERIC = new Set(['session', 'sessions', 'appointment', 'appointments', 'first', 'initial', 'standard', 'visit', 'booking', 'with', 'and', 'the', 'new']);
export function siteServices(services = [], text = '') {
  const t = String(text).toLowerCase();
  const kept = services.filter((s) => String(s.name || '').toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^\p{L}]+/u)
    .filter((w) => w.length >= 3 && !SERVICE_GENERIC.has(w)).every((w) => t.includes(w)));
  return kept.length ? kept : [{ name: 'Appointment', minutes: 30 }];
}

/** Start a demo; the reading happens in the background (status is polled). Returns { token }. */
export async function startDemo(rawUrl, { ip = '' } = {}) {
  if (process.env.INSTANT_DEMO === 'false') throw Object.assign(new Error('Instant demos are switched off right now – book a demo instead.'), { status: 503 });
  if (!directConfigured()) throw Object.assign(new Error('The AI is not connected yet – book a demo instead.'), { status: 503 });
  let u;
  try { u = new URL(/^https?:\/\//i.test(String(rawUrl).trim()) ? String(rawUrl).trim() : `https://${String(rawUrl).trim()}`); } catch { u = null; }
  const local = !u || !/\./.test(u.hostname) || /^(localhost|[\d.]+|\[.*\])$/i.test(u.hostname);
  if (!u || (local && !config.allowPrivateFetch)) throw Object.assign(new Error('Please enter your website address, e.g. yourshop.co.uk'), { status: 400 });
  const base = siteBase(u.href) || u.origin;
  const day = new Date().toISOString().slice(0, 10);
  const n = Number(kvGet(`idemo_count:${day}`) || 0);
  if (n >= DAILY_CAP) throw Object.assign(new Error("We've had a lot of demos today – book a demo and we'll set yours up personally."), { status: 429 });
  kvSet(`idemo_count:${day}`, String(n + 1));

  const token = randomToken(18);
  const { tenant } = createTenant({ name: u.hostname.replace(/^www\./, ''), plan: 'starter' });
  updateTenantSettings(tenant.id, {
    demo: { expiresAt: new Date(Date.now() + DEMO_HOURS * 3600000).toISOString(), url: base, token, startedAt: new Date().toISOString() },
    business: { website: base, supportHours: '' },
    store: { type: 'none' },
    knowledge: { autoRefresh: false },
    report: { monthlyEmail: false, unansweredEmail: false },
  });
  kvSet(`idemo:${token}`, tenant.id);
  setState(token, { status: 'reading', step: 'Opening your website', pages: 0, origin: base, ipHash: ip ? String(ip).slice(0, 3) : '' });
  buildDemo(tenant.id, token, base).catch((e) => { console.warn('[instant demo]', e.message); setState(token, { status: 'failed', error: friendly(e) }); });
  return { token };
}

const friendly = (e) => (/abort|timeout|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed/i.test(e.message) ? "We couldn't open that website. Check the address, or book a demo and we'll set it up for you." : e.message);

async function buildDemo(tenantId, token, origin) {
  const site = await detectWebsite(origin);
  const name = (site.name || new URL(site.origin).hostname.replace(/^www\./, '')).slice(0, 80);
  const shopify = site.platform === 'shopify';
  const SYM = { GBP: '£', USD: '$', EUR: '€', AED: 'AED ', INR: '₹', AUD: 'A$', CAD: 'C$' };
  const before = getTenant(tenantId).settings;
  updateTenantSettings(tenantId, {
    // the defaults were written with the bare domain as the name – redo the ones that show it
    business: { name, welcomeMessage: String(before.business?.welcomeMessage || '').split(before.business?.name || '\u0000').join(name), website: site.origin, ...(site.currency ? { currency: site.currency, currencySymbol: SYM[site.currency] || `${site.currency} ` } : {}) },
    ai: { assistantName: `${name} assistant`, about: [site.description, site.city && `Based in ${site.city}${site.country ? ', ' + site.country : ''}.`].filter(Boolean).join(' ') },
    ...(shopify ? { store: { type: 'shopify_public', shopify: { domain: new URL(site.origin).host, origin: site.origin } } } : {}),
  });
  getDb().prepare('UPDATE tenants SET name = ? WHERE id = ?').run(name, tenantId);
  setState(token, { step: shopify ? 'Connecting your Shopify catalogue' : 'Reading your pages', name, shopify });

  const usual = shopify
    ? ['/', '/policies/shipping-policy', '/policies/refund-policy', '/pages/faq', '/pages/faqs', '/pages/about', '/pages/about-us', '/pages/contact']
    : ['/', '/about', '/about-us', '/faq', '/faqs', '/contact', '/prices', '/pricing', '/fees', '/fee-guide', '/price-list', '/services', '/delivery', '/returns'];
  const fromMap = (await sitemapPages(site.origin, { limit: 60 }).catch(() => [])).map((x) => { try { return new URL(x).pathname; } catch { return null; } }).filter(Boolean);
  const homeHtml = (await safeFetch(site.origin).catch(() => null))?.body || '';
  const fromMenu = pageLinks(homeHtml, site.origin);
  // pages the site really links to come before guessed paths; then the ones customers ask about most (prices, contact...)
  const basePath = new URL(site.origin).pathname.replace(/\/+$/, '');
  const inSite = (p) => (!basePath ? p : p === basePath || p.startsWith(basePath + '/') ? p.slice(basePath.length) || '/' : null);
  const ranked = rankPaths([...fromMenu, ...fromMap].map(inSite).filter(Boolean));
  // ten near-identical area pages or the blog shouldn't use up the page budget: read those only if pages are left
  const later = new Set(lastResortPaths(ranked));
  const known = ranked.filter((p) => !later.has(p));
  // "/about-us" and "/about-us/" are one page: read it once (the demo reads at most MAX_PAGES)
  const seen = new Set();
  const paths = ['/', ...known.slice(0, 20), ...usual, ...known.slice(20), ...later].filter((p) => { const k = p.toLowerCase().replace(/\/+$/, '') || '/'; if (seen.has(k) || SKIP.test(p)) return false; seen.add(k); return true; });
  let ok = 0;
  const deadline = Date.now() + 40000;
  for (let i = 0; i < paths.length && ok < MAX_PAGES && Date.now() < deadline;) {
    const batch = paths.slice(i, i + Math.min(4, MAX_PAGES - ok)); // never more than MAX_PAGES in all
    i += batch.length;
    const res = await Promise.allSettled(batch.map((p) => importUrl(tenantId, site.origin + p)));
    ok += res.filter((r) => r.status === 'fulfilled').length;
    setState(token, { pages: ok, step: `Read ${ok} page${ok === 1 ? '' : 's'}` });
  }
  if (!ok && !shopify) {
    // blocked, or built entirely in the browser: ask the visitor for the facts instead of giving up
    setState(token, { status: 'needs_text', step: "We couldn't read your website", name, site: { origin: site.origin, description: site.description || '' }, tenantId });
    return;
  }
  // the menu or price list posted as a PDF / photo on the home page (takeaways often have nothing else): 20s at most
  if (homeHtml) {
    setState(token, { step: 'Looking for your menu or price list' });
    await Promise.race([importMenuFiles(tenantId, site.origin, [homeHtml], { maxPdfs: 2, maxImages: 1 }), new Promise((r) => setTimeout(r, 20000))]).catch(() => {});
  }
  return finishDemo(tenantId, token, { name, site, shopify });
}

/** Max text a visitor can paste for a demo (about 4 pages of A4). */
export const MAX_PASTE = 20000;

/**
 * The visitor's own words (or their menu photo, read by the AI) when the website couldn't be read.
 * Saved as knowledge, then the demo is finished as usual. → true, or throws a friendly error.
 */
export async function demoFromText(token, { text = '', image = null, mime = '' } = {}) {
  const s = state(token);
  if (!s || s.status !== 'needs_text' || !s.tenantId || !getTenant(s.tenantId)) throw Object.assign(new Error('This demo has expired – start again from the home page.'), { status: 410 });
  const t = String(text || '').replace(/\r/g, '').trim().slice(0, MAX_PASTE);
  let lines = '';
  if (image) {
    const { readMenu } = await import('./menuImport.js');
    const m = await readMenu(s.tenantId, Buffer.from(String(image).replace(/^data:[^,]*,/, ''), 'base64'), mime);
    const cat = (id) => m.categories.find((c) => c.id === id)?.title || '';
    lines = m.products.map((p) => `${cat(p.category) ? cat(p.category) + ': ' : ''}${p.title} – £${p.price.toFixed(2)}${p.variants ? ` (${p.variants.map((v) => `${v.title} £${v.price.toFixed(2)}`).join(', ')})` : ''}${p.description ? ` – ${p.description}` : ''}`).join('\n');
  }
  if (t.length < 60 && !lines) throw Object.assign(new Error('Please paste a few lines about your business – what you sell or do, prices, opening hours, where you are – or add a photo of your menu or price list.'), { status: 400 });
  if (t) addTextDoc(s.tenantId, { name: 'About the business (from the owner)', text: t });
  if (lines) addTextDoc(s.tenantId, { name: 'Menu / price list (from a photo)', text: lines });
  setState(token, { status: 'reading', step: 'Writing your welcome menu and questions', pages: 1 });
  finishDemo(s.tenantId, token, { name: s.name, site: s.site || { origin: s.origin }, shopify: false }).catch((e) => { console.warn('[instant demo]', e.message); setState(token, { status: 'failed', error: friendly(e) }); });
  return true;
}

async function finishDemo(tenantId, token, { name, site, shopify }) {
  setState(token, { step: 'Writing your welcome menu and questions' });
  const auto = import('./autoSetup.js').then(({ autoSetup }) => autoSetup(tenantId)).then(async (r) => {
    // a salon, clinic or experience: let them try real booking (typical services and times) in the demo
    const { TRADES } = await import('./trades.js');
    const t = getTenant(tenantId), T = TRADES[t?.settings?.trade];
    if (T?.bookings && t.settings.store?.type === 'none' && !t.settings.bookings?.enabled) {
      // only the trade's sample services the site itself mentions (no "Personal training taster" at a gym that has none)
      const text = getDb().prepare("SELECT GROUP_CONCAT(c.text, ' ') AS t FROM knowledge_chunks c JOIN knowledge_docs k ON k.id = c.doc_id WHERE c.tenant_id = ? AND k.status NOT IN ('deleted', 'to_delete')").get(tenantId)?.t || '';
      // only if the site itself talks about booking: a barber with just a phone number got "type *book* and pick a
      // time", a booking method it doesn't have (Grok QA, Dec 2026)
      if (/\b(book(ing|ings)?|appointments?|reserv(e|ation|ations))\b/i.test(text)) updateTenantSettings(tenantId, { bookings: { enabled: true, days: 14, perSlot: 1, autoConfirm: false, reminderHours: 0, ...T.bookings, services: siteServices(T.bookings.services, text) }, demo: { bookings: true } });
    }
    return r;
  }).catch(() => null);
  let suggestions = [];
  try {
    const docs = listDocs(tenantId).slice(0, 10).map((d) => `- ${d.name}`).join('\n');
    const r = await chatCompletion({
      temperature: 0.3, maxTokens: 200,
      messages: [{ role: 'user', content: `A business called "${name}" (${site.description || site.origin}) has these website pages:\n${docs || '(home page only)'}${shopify ? '\nIt sells products online (Shopify).' : ''}\n\nWrite 4 short questions a real customer would send this business on WhatsApp, which its pages can answer (delivery, prices, opening hours, returns, specific products or services...). Max 8 words each. Output a JSON array of strings only.` }],
    });
    const raw = String(r.choices?.[0]?.message?.content || '').replace(/```(json)?/g, '');
    suggestions = JSON.parse(raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1)).filter((s) => typeof s === 'string').map((s) => s.slice(0, 80)).slice(0, 4);
  } catch {}
  if (suggestions.length < 2) suggestions = shopify ? ['How much is delivery?', 'Can I return an item?', 'What do you recommend under £50?', 'How long does delivery take?'] : ['What are your opening hours?', 'How much does it cost?', 'Where are you based?', 'How do I book?'];
  await auto;
  setState(token, { status: 'ready', step: 'Ready', suggestions, tenantId });
}

/** Signup with a demo token: the demo shop becomes the customer's real shop. Returns { tenant, adminKey } or null. */
export function claimDemo(token, { name, email }) {
  const t = demoTenantForToken(token);
  if (!t) return null;
  // a kept demo becomes a live (protected) shop; the demo's sample booking times are switched off (the owner sets real ones)
  if (t.settings.demo?.bookings) updateTenantSettings(t.id, { bookings: { enabled: false } });
  updateTenantSettings(t.id, { demo: null, claimedFromDemoAt: new Date().toISOString(), knowledge: { autoRefresh: true }, report: { monthlyEmail: true, unansweredEmail: true }, ...(name ? { business: { name } } : {}) });
  if (name) getDb().prepare('UPDATE tenants SET name = ? WHERE id = ?').run(name, t.id);
  getDb().prepare("UPDATE tenants SET owner_email = ?, trial_ends_at = datetime('now', ?), subscription_status = 'trialing' WHERE id = ?").run(email, `+${config.trialDays} days`, t.id);
  getDb().prepare('DELETE FROM kv WHERE key = ?').run(`idemo:${token}`);
  forgetDemo(t.id); // the demo's phone code stops (their own number is connected later)
  const { adminKey } = rotateKeys(t.id);
  return { tenant: getTenant(t.id), adminKey };
}

/** Hourly: delete demo shops nobody kept. */
export function cleanupDemos(now = Date.now()) {
  let n = 0;
  for (const t of listTenants()) {
    if (!isDemo(t) || Date.parse(t.settings.demo.expiresAt) > now) continue;
    getDb().prepare('DELETE FROM kv WHERE key IN (?, ?)').run(`idemo:${t.settings.demo.token}`, `idemo_state:${t.settings.demo.token}`);
    forgetDemo(t.id);
    deleteTenant(t.id);
    n++;
  }
  return n;
}

// ---------- pages ----------

function demoPage(token, s, layout) {
  const name = esc(s?.name || 'your business');
  const body = `
<section class="hero" style="padding-bottom:20px"><div class="wrap">
<h1 id="h">${s?.status === 'ready' ? `Meet the ${name} assistant` : 'Building your assistant…'}</h1>
<p class="lead" id="lead">${s?.status === 'ready' ? `It has read ${s.pages || 'your'} pages of ${esc(s.origin)}${s.shopify ? ' and is connected to your Shopify catalogue' : ''}. Ask it what your customers ask you.` : 'Reading your website. This usually takes 20–40 seconds.'}</p>
</div></section>
<section style="border-top:0;padding-top:0"><div class="wrap demo-grid">
<div>
  <div class="card" id="progress" ${s?.status === 'ready' ? 'hidden' : ''}><ol class="ticks" id="ticks"><li id="t1">Opening your website</li><li id="t2">${s?.shopify ? 'Connecting your catalogue' : 'Reading your pages'}</li><li id="t3">Writing questions your customers ask</li></ol><p class="mute" id="step">${esc(s?.step || '')}</p></div>
  <div id="ready" ${s?.status === 'ready' ? '' : 'hidden'}>
    <h2 style="margin-top:0">Try asking</h2>
    <div id="chips" class="chips"></div>
    <div class="card" id="onphone" style="margin-top:18px" hidden><h3 style="margin-top:0">📱 Try it on your own WhatsApp</h3>
      <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap"><div id="qr" style="background:#fff;padding:8px;border-radius:8px;line-height:0" aria-label="QR code"></div>
      <div style="flex:1;min-width:200px"><p class="mute" style="margin-top:0">Scan with your phone camera, or tap the button on your phone. WhatsApp opens with a code – press send, and your assistant answers you right there, just like your customers would see it.</p>
      <p><a class="btn" id="phonelink" href="#" target="_blank" rel="noopener">Open in WhatsApp</a></p><p class="mute" style="font-size:13px">Sent from our demo number. Type <b>exit demo</b> to stop.</p></div></div></div>
    <div class="card" id="twin" style="margin-top:18px" hidden><h3 style="margin-top:0">What your assistant learnt</h3><p class="mute" id="twinsum"></p><div id="twinlist"></div>
      <details style="margin-top:8px"><summary class="mute">Pages it read</summary><ul class="mute" id="twinpages" style="font-size:14px"></ul></details>
      <p class="mute" style="font-size:13px">Found by reading your pages with fixed rules, not AI guesses. Where something is missing, the assistant says so instead of making it up.</p></div>
    <div class="card" style="margin-top:18px"><h3 style="margin-top:0">Like it? Keep it.</h3>
      <p class="mute">Start your free trial and this exact assistant becomes yours: we keep everything it learnt, add it to your website with one line, and connect your WhatsApp when you're ready.</p>
      <p><a class="btn" id="keep" href="/signup?demo=${esc(token)}&website=${encodeURIComponent(s?.origin || '')}">Keep this assistant – start free trial</a> <a class="btn ghost" href="/signup?demo=${esc(token)}&plan=free&website=${encodeURIComponent(s?.origin || '')}">Keep it free (website chat only)</a></p>
      <p class="mute" style="font-size:13px">This demo is deleted after ${DEMO_HOURS} hours if you don't keep it. No card needed to try.</p></div>
  </div>
  <div class="card" id="needtext" hidden><h3 style="margin-top:0">Your website wouldn't let us read it – tell us instead</h3>
    <p class="mute">Some sites block automatic reading or are built in a way we can't read yet. Paste a few lines – what you sell or do, prices, opening hours, where you are, how people order or book – or add a photo of your menu or price list. Your assistant is built from that in a minute.</p>
    <textarea id="ntext" rows="7" style="width:100%;padding:10px;border-radius:10px;border:1px solid var(--line)" maxlength="20000" placeholder="e.g. Family bakery in Leith. Sourdough £4.50, croissants £2.20. Open Tue–Sat 8am–3pm. Order for collection by phone 0131 …"></textarea>
    <p><label class="mute">Menu or price list photo (optional) <input type="file" id="nfile" accept="image/jpeg,image/png,image/webp,application/pdf"></label></p>
    <p><button class="btn" id="ngo">Build my assistant</button> <span id="nerr" class="mute"></span></p></div>
  <div class="card" id="failed" hidden><h3 style="margin-top:0">We couldn't build it automatically</h3><p id="ferr" class="mute"></p><p><a class="btn" href="/demo">Book a demo instead</a></p></div>
</div>
<div><div class="phone" aria-label="Chat preview"><div id="wbox" class="ph-box"><div class="ph-msgs"><div class="ph-note">Building your assistant…</div></div></div></div>
  <p class="mute" style="text-align:center;font-size:13px">🔒 Demo chat – messages are not sent to anyone</p></div>
</div></section>
<style>
.demo-grid{display:grid;grid-template-columns:1fr 360px;gap:28px;align-items:start}@media(max-width:820px){.demo-grid{grid-template-columns:1fr}}
.phone{border:10px solid #1b1f1d;border-radius:34px;overflow:hidden;background:#efeae2;height:620px;display:flex;flex-direction:column;box-shadow:0 18px 40px rgba(0,0,0,.18);max-width:360px;width:100%;margin:0 auto}
.ph-top{background:#075e54;color:#fff;display:flex;gap:10px;align-items:center;padding:12px}.ph-av{width:36px;height:36px;border-radius:50%;background:#25d366;display:grid;place-items:center;font-weight:700}
.ph-box{flex:1;min-height:0;display:flex;flex-direction:column}.ph-box .wc-p{border-radius:0!important;box-shadow:none!important}.ph-msgs{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:6px}.ph-note{align-self:center;background:#fff7d6;color:#5b5030;font-size:12px;padding:4px 10px;border-radius:8px;margin-bottom:6px}
.b{max-width:85%;padding:7px 10px;border-radius:8px;font-size:14.5px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word;color:#111;box-shadow:0 1px 1px rgba(0,0,0,.08)}.b.in{background:#fff;align-self:flex-start}.b.out{background:#d9fdd3;align-self:flex-end}
.b a{color:#0b6b38}.btns{display:flex;flex-wrap:wrap;gap:6px;align-self:flex-start;max-width:85%}.btns button{background:#fff;border:1px solid #cfd8d3;color:#0b6b38;border-radius:16px;padding:6px 10px;font-size:13.5px;cursor:pointer}
.ph-in{display:flex;gap:6px;padding:8px;background:#f0f0f0}.ph-in input{flex:1;border:0;border-radius:20px;padding:10px 14px;font-size:15px}.ph-in button{border:0;background:#128c4a;color:#fff;border-radius:50%;width:42px;height:42px;font-size:16px;cursor:pointer}
.chips{display:flex;flex-wrap:wrap;gap:8px}.chips button{border:1px solid var(--line);background:var(--card,#fff);border-radius:20px;padding:9px 14px;font-size:15px;cursor:pointer;color:inherit}
.ticks{padding-left:20px}.ticks li{margin:6px 0;color:var(--mute,#5d6b63)}.ticks li.on{color:inherit;font-weight:600}.ticks li.done::marker{content:"✓  "}
.typing{align-self:flex-start;background:#fff;border-radius:8px;padding:8px 12px;font-size:13px;color:#667}
</style>
<script>
(() => {
  const token = ${JSON.stringify(token)};
  let tenant = ${JSON.stringify(s?.tenantId || '')};
  const $ = (id) => document.getElementById(id);
  const ask = (q) => { if (window.waChat) window.waChat.ask(q); };
  function ready(st) {
    tenant = st.tenantId; $('progress').hidden = true; $('ready').hidden = false;
    $('h').textContent = 'Meet the ' + (st.name || 'your') + ' assistant';
    $('lead').textContent = 'It has read ' + st.pages + ' pages of ' + st.origin + (st.shopify ? ' and is connected to your Shopify catalogue' : '') + '. Ask it what your customers ask you.';
    $('chips').innerHTML = ''; (st.suggestions || []).forEach((q) => { const b = document.createElement('button'); b.textContent = q; b.onclick = () => ask(q); $('chips').appendChild(b); });
    // the real website chat (calendar, buttons, file upload), shown inside the phone
    twin();
    if (st.phone) {
      $('phonelink').href = st.phone; $('onphone').hidden = false;
      const draw = () => { try { const q = window.qrcode(0, 'M'); q.addData(st.phone); q.make(); $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: false }); } catch (e) { $('qr').hidden = true; } };
      if (window.qrcode) draw(); else { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js'; s.onload = draw; s.onerror = () => { $('qr').hidden = true; }; document.body.appendChild(s); }
    }
    if (!window.__waChat) { $('wbox').innerHTML = ''; const sc = document.createElement('script'); sc.src = '/chat-widget/' + encodeURIComponent(tenant) + '.js'; sc.setAttribute('data-embed', '#wbox'); document.body.appendChild(sc); }
  }
  const h = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  async function twin() {
    const tw = await fetch('/try/' + token + '/twin').then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!tw) return;
    const icon = { found: '✅', uncertain: '⚠️', missing: '➖' };
    $('twinsum').textContent = tw.summary.found + ' found · ' + tw.summary.uncertain + ' to check · ' + tw.summary.missing + ' missing, from ' + tw.summary.pages + ' pages.';
    $('twinlist').innerHTML = tw.facts.map((f) => '<div style="border-top:1px solid var(--line);padding:8px 0"><b>' + icon[f.status] + ' ' + h(f.label) + '</b>'
      + (f.status === 'missing' ? '<div class="mute" style="font-size:14px">Not on your pages. ' + h(f.ifMissing) + '</div>'
        : (f.why ? '<div style="font-size:14px;color:#8a5a00">' + h(f.why) + '</div>' : '') + '<ul style="margin:4px 0;padding-left:18px;font-size:14px">' + f.values.slice(0, 3).map((v) => '<li>' + h(v.value) + ' <span class="mute" style="font-size:12px">– ' + (/^https?:/.test(v.source.url || '') ? '<a href="' + h(v.source.url) + '" target="_blank" rel="noopener nofollow">' + h(v.source.page) + '</a>' : h(v.source.page)) + '</span></li>').join('') + '</ul>')
      + '</div>').join('');
    $('twinpages').innerHTML = tw.pages.map((p) => '<li>' + (/^https?:/.test(p.url || '') ? '<a href="' + h(p.url) + '" target="_blank" rel="noopener nofollow">' + h(p.name) + '</a>' : h(p.name)) + '</li>').join('');
    $('twin').hidden = false;
  }
  if ($('ngo')) $('ngo').onclick = async () => {
    $('nerr').textContent = 'Building…'; $('ngo').disabled = true;
    const f = $('nfile').files[0];
    const body = { text: $('ntext').value };
    if (f) { if (f.size > 8 * 1024 * 1024) { $('nerr').textContent = 'That file is too big (max 8 MB).'; $('ngo').disabled = false; return; } body.image = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(f); }); body.mime = f.type; }
    const r = await fetch('/try/' + token + '/text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json()).catch(() => ({ error: 'Network error – please try again.' }));
    $('ngo').disabled = false;
    if (r.error) { $('nerr').textContent = r.error; return; }
    $('needtext').hidden = true; $('progress').hidden = false; $('h').textContent = 'Building your assistant…'; poll();
  };
  async function poll() {
    const st = await fetch('/try/' + token + '/status').then((r) => r.json()).catch(() => null);
    if (!st) return setTimeout(poll, 2000);
    $('step').textContent = st.step || '';
    const at = st.status === 'ready' ? 4 : /question/i.test(st.step) ? 3 : st.pages || /Read|Connect/.test(st.step) ? 2 : 1;
    ['t1', 't2', 't3'].forEach((id, i) => { $(id).className = i + 1 < at ? 'done' : i + 1 === at ? 'on' : ''; });
    if (st.status === 'ready') return ready(st);
    if (st.status === 'needs_text') { $('progress').hidden = true; $('needtext').hidden = false; $('h').textContent = 'Almost there'; return; }
    if (st.status === 'failed' || st.status === 'gone') { $('progress').hidden = true; $('failed').hidden = false; $('ferr').textContent = st.error || 'This demo has expired.'; $('h').textContent = 'Sorry about that'; return; }
    setTimeout(poll, 1500);
  }
  ${s?.status === 'ready' ? `ready(${JSON.stringify({ tenantId: s.tenantId, name: s.name, pages: s.pages, origin: s.origin, shopify: !!s.shopify, suggestions: s.suggestions || [], phone: s.tenantId ? demoPhoneLink(s.tenantId) : null }).replace(/</g, '\\u003c')});` : 'poll();'}
})();
</script>`;
  return layout('/try', body, { title: `${s?.name ? s.name + ' – ' : ''}your AI assistant demo`, description: 'Your own AI assistant, built from your website.', noindex: true });
}

export function instantDemoRouter(layout) {
  const r = express.Router();
  const limiter = rateLimit({ windowMs: 3600000, max: 4 });
  // "Try it on your website" links from every page land here (it used to be a 404: the form was only on the home page)
  r.get('/try', (req, res) => {
    res.send(layout('/try', `
<section class="hero"><div class="wrap">
<h1>See your own assistant in 60 seconds</h1>
<p class="lead">Type your website. We read a few of its public pages and you chat with an assistant that knows your products, prices and opening hours – the one your customers would talk to.</p>
<form class="tryform" method="post" action="/try">
<label for="tryurl2" class="tlabel">Your website:</label>
<div class="trow"><input id="tryurl2" name="website" required placeholder="yourshop.co.uk" autocomplete="url" inputmode="url" value="${esc(String(req.query.website || '').slice(0, 200))}"><input type="text" name="company_website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"><button class="btn" type="submit">Build my assistant</button></div>
<p class="mute" style="font-size:13px;margin:6px 0 0">Free, no sign-up, no card. No website, or one we can't read? You can paste a few lines about your business instead.</p>
</form>
</div></section>`, { title: 'Try your own assistant', description: 'Type your website and chat with your own AI assistant in about a minute. Free, no sign-up.' }));
  });
  r.post('/try', limiter, express.urlencoded({ extended: false, limit: '4kb' }), express.json({ limit: '4kb' }), async (req, res) => {
    const wantsJson = req.is('application/json');
    if (req.body?.company_website) return res.status(400).end(); // bot trap
    try {
      const { token } = await startDemo(req.body?.website, { ip: req.ip });
      return wantsJson ? res.status(202).json({ token, url: `/try/${token}` }) : res.redirect(303, `/try/${token}`);
    } catch (e) {
      return wantsJson ? res.status(e.status || 400).json({ error: e.message }) : res.status(e.status || 400).type('html').send(layout('/try', `<section class="hero"><div class="wrap"><h1>Hmm.</h1><p class="lead">${esc(e.message)}</p><p><a class="btn" href="/#try">Try again</a> <a href="/demo">or book a demo</a></p></div></section>`, { noindex: true }));
    }
  });
  r.get('/try/:token', (req, res) => {
    const s = state(req.params.token);
    if (!s) return res.status(404).type('html').send(layout('/try', '<section class="hero"><div class="wrap"><h1>This demo has expired</h1><p class="lead">Demos are kept for 48 hours. Build a new one in a minute.</p><p><a class="btn" href="/#try">Build my assistant</a></p></div></section>', { noindex: true }));
    res.set('Cache-Control', 'no-store').type('html').send(demoPage(req.params.token, s, layout));
  });
  // Business Twin: what the demo learnt, each fact with its page (src/businessTwin.js). Only once the demo is ready.
  r.get('/try/:token/twin', async (req, res) => {
    const st = state(req.params.token), t = demoTenantForToken(req.params.token);
    if (!t || st?.status !== 'ready') return res.status(404).json({ error: 'Not ready' });
    const { buildTwin } = await import('./businessTwin.js');
    res.set('Cache-Control', 'no-store').json(buildTwin(t));
  });
  // the website couldn't be read: the visitor pastes their details or sends a menu photo
  r.post('/try/:token/text', limiter, async (req, res) => {
    try { await demoFromText(req.params.token, { text: req.body?.text, image: req.body?.image || null, mime: req.body?.mime || '' }); res.status(202).json({ ok: true }); } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong – please try again.' }); }
  });
  r.get('/try/:token/status', (req, res) => {
    const s = state(req.params.token);
    res.set('Cache-Control', 'no-store').json(s ? { status: s.status, step: s.step, pages: s.pages, name: s.name, origin: s.origin, shopify: !!s.shopify, suggestions: s.suggestions || [], tenantId: s.status === 'ready' ? s.tenantId : undefined, phone: s.status === 'ready' && s.tenantId ? demoPhoneLink(s.tenantId) : null, error: s.error } : { status: 'gone' });
  });
  return r;
}
