/*
 * Print & share kit (/kit/<businessId>): everything a shop needs to get customers into its WhatsApp chat, free.
 *  - A4 poster, window sticker, bag/box sticker and numbered table cards, each with a QR code;
 *  - an "Order on WhatsApp" button to paste into any website;
 *  - a share link for every product that opens WhatsApp with the order already typed.
 * Every QR / link carries a source tag ([src:poster], [src:table-5]…) so the owner sees which ones bring customers,
 * and a table number is put on the order. Without a WhatsApp number the codes open the shop's order page instead.
 * QR codes are drawn in the browser (qrcode-generator from cdnjs). Nothing here costs anything to run.
 */
import { helloText, publicNumber } from './sharedNumber.js';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The link a code opens: WhatsApp with a tagged first message, or the order page with ?src=. */
export function kitLink(tenant, { src, text = 'Hi!', publicUrl = '' } = {}) {
  text = helloText(tenant, text); // "Hi RC Shopper!" on a shared number
  const number = publicNumber(tenant);
  const tag = src ? ` [src:${src}]` : '';
  if (number.length > 6) return `https://wa.me/${number}?text=${encodeURIComponent(`${text}${tag}`)}`;
  return `${publicUrl}/s/${encodeURIComponent(tenant.id)}${src ? `?src=${encodeURIComponent(src)}` : ''}`;
}

/** "[src:table-5]" in a first message → { src: 'table-5', table: 5, text: rest } (null when there's no tag). */
export function readSourceTag(text) {
  const m = String(text || '').match(/\[src:([a-z0-9_-]{1,30})\]/i);
  if (!m) return null;
  const src = m[1].toLowerCase();
  const table = src.match(/^table-(\d{1,3})$/)?.[1];
  return { src, table: table ? Number(table) : null, text: String(text).replace(m[0], '').replace(/\s+/g, ' ').trim() };
}

export function renderKit(tenant, products = [], { publicUrl = '', tables = 6 } = {}) {
  const S = tenant.settings;
  const name = S.business?.name || tenant.name;
  const sym = S.business?.currencySymbol || '£';
  const wa = publicNumber(tenant).length > 6;
  const verb = S.store?.type === 'none' ? 'Message us' : 'Order';
  const logo = S.business?.logoUrl ? `<img src="${esc(S.business.logoUrl)}" alt="" style="max-height:70px;max-width:60%">` : '';
  const qr = (link, size) => `<div class="qr" data-qr="${esc(link)}" data-size="${size}"></div>`;
  const n = Math.max(1, Math.min(Number(tables) || 6, 40));
  const tableCards = Array.from({ length: n }, (_, i) => `<div class="tcard"><div class="tnum">Table ${i + 1}</div>${qr(kitLink(tenant, { src: `table-${i + 1}`, text: `Hi! Table ${i + 1}`, publicUrl }), 4)}<div class="small">Scan to ${verb.toLowerCase()} – no app needed</div></div>`).join('');
  const button = kitLink(tenant, { src: 'website', publicUrl });
  const snippet = `<a href="${button}" target="_blank" rel="noopener" style="display:inline-flex;align-items:center;gap:8px;background:#25d366;color:#fff;font:600 16px/1 system-ui,sans-serif;padding:12px 18px;border-radius:24px;text-decoration:none">💬 ${verb} on WhatsApp</a>`;
  const dishes = products.slice(0, 60).map((p) => {
    const link = wa ? kitLink(tenant, { text: `Hi! I'd like to order ${p.title} [ref:${p.id}]`, publicUrl }) : `${publicUrl}/s/${encodeURIComponent(tenant.id)}`;
    return `<tr><td>${esc(p.title)} <span class="mute">${p.price != null ? `${esc(sym)}${Number(p.price).toFixed(2)}` : ''}</span></td><td><input readonly value="${esc(link)}" onclick="this.select()"> <button class="btn ghost copy" data-copy="${esc(link)}">Copy</button></td></tr>`;
  }).join('');
  return `
<style>
.sheet{background:#fff;color:#111;border:1px solid var(--line);border-radius:14px;padding:28px;margin-bottom:14px;text-align:center}
.sheet h2{font-size:42px;margin:6px 0;color:#111}.sheet .big{font-size:22px}.qr svg{width:100%;height:auto;max-width:320px}
.sticker{max-width:380px;margin:0 auto}.sticker h2{font-size:30px}.bag{max-width:260px;margin:0 auto}.bag h2{font-size:20px}
.tables{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}.tcard{background:#fff;color:#111;border:2px dashed #bbb;border-radius:12px;padding:14px;text-align:center}
.tnum{font-size:22px;font-weight:700}.small{font-size:12px;color:#444}.tcard .qr svg{max-width:150px}
input[readonly]{width:62%;padding:6px;border-radius:6px;border:1px solid var(--line);font-size:12px}
textarea.code{width:100%;min-height:80px;font:12px monospace}
@media print{.noprint{display:none!important}body{background:#fff}main{max-width:none;padding:0}.sheet,.tcard{border:0;page-break-inside:avoid}.sheet{page-break-after:always;min-height:95vh}}
</style>
<div class="card noprint"><h1>🖨️ Print & share kit – ${esc(name)}</h1>
<p class="mute">Print these and put them where customers see them: the window, the counter, tables, bags. Scanning one opens ${wa ? 'a WhatsApp chat with your assistant' : 'your order page'} – no app to download.${wa ? '' : ' <b>Add your WhatsApp number in Settings to make these open WhatsApp.</b>'} Each one is tagged, so you can see which ones bring customers.</p>
<p><button class="btn" onclick="window.print()">Print everything</button></p></div>

<div class="sheet"><div>${logo}</div><div class="big">${esc(name)}</div><h2>${verb} on WhatsApp</h2>${qr(kitLink(tenant, { src: 'poster', publicUrl }), 8)}<p class="big">Scan with your phone camera</p><p>We reply straight away – menu, prices, opening times, ${S.store?.type === 'none' ? 'bookings' : 'ordering and payment'}.</p></div>
<div class="sheet sticker"><h2>💬 ${verb} on WhatsApp</h2>${qr(kitLink(tenant, { src: 'window', publicUrl }), 6)}<p><b>${esc(name)}</b></p></div>
<div class="sheet bag"><h2>Order again on WhatsApp</h2>${qr(kitLink(tenant, { src: 'bag', text: 'Hi! I\'d like to order again', publicUrl }), 4)}<p class="small">${esc(name)}</p></div>

<div class="card"><h2>Table cards</h2><p class="mute noprint">Orders from a table card say which table. <a href="?tables=${n + 6}">Need more?</a></p><div class="tables">${tableCards}</div></div>

<div class="card noprint"><h2>"${verb} on WhatsApp" button for your website</h2><p class="mute">Paste this into your website (Wix, Squarespace, WordPress, Shopify: an "HTML" or "Embed" block).</p>
<p>${snippet}</p><textarea class="code" readonly onclick="this.select()">${esc(snippet)}</textarea><p><button class="btn ghost copy" data-copy="${esc(snippet)}">Copy the code</button></p></div>

${dishes ? `<div class="card noprint"><h2>Share links for each item</h2><p class="mute">Put these in Instagram posts, Facebook, emails or texts. Tapping one opens WhatsApp with the order already typed.</p><div class="tablewrap"><table>${dishes}</table></div></div>` : ''}

<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js"></script>
<script>
(function(){
  document.querySelectorAll('[data-qr]').forEach(function(el){ try { var q = qrcode(0, 'M'); q.addData(el.getAttribute('data-qr')); q.make(); el.innerHTML = q.createSvgTag({ cellSize: Number(el.getAttribute('data-size')) || 5, margin: 2, scalable: true }); } catch (e) { el.textContent = el.getAttribute('data-qr'); } });
  document.querySelectorAll('.copy').forEach(function(b){ b.onclick = function(){ navigator.clipboard && navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function(){ b.textContent = 'Copied ✓'; setTimeout(function(){ b.textContent = 'Copy'; }, 1500); }); }; });
})();
</script>`;
}
