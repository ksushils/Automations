import express from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { randomToken, safeEqual } from './crypto.js';
import { getTenant, updateTenantSettings } from './tenants.js';
import { getOrder, updateOrder, sendOrderUpdate } from './bot/orders.js';

/*
 * Kitchen screen and order tickets: a tablet (or any browser) by the counter shows new orders as big tickets, beeps,
 * and the team taps Start → Ready (or Out for delivery) → Done. Each tap tells the customer on WhatsApp ("being
 * prepared", "ready for collection", "on its way"). Every ticket prints on an 80mm receipt printer; with "auto-print"
 * on, new orders print by themselves (silently when Chrome runs with --kiosk-printing and the receipt printer is the
 * default printer).
 * No dashboard login on the tablet: it opens a secret link (settings.kitchen.key, encrypted, can be replaced).
 * settings.kitchen = { key, notify: true }
 */

const OPEN = ['pending', 'new', 'confirmed', 'preparing', 'ready', 'shipped'];
const NEXT = { preparing: true, ready: true, shipped: true, completed: true };

export function ensureKitchenKey(tenant, { fresh = false } = {}) {
  const k = tenant.settings.kitchen?.key;
  if (k && !fresh) return k;
  const key = randomToken(18);
  updateTenantSettings(tenant.id, { kitchen: { key } });
  return key;
}
export const kitchenUrl = (tenantId, key) => `${config.publicUrl}/kitchen/${encodeURIComponent(tenantId)}?k=${encodeURIComponent(key)}`;
const keyOk = (t, k) => !!t?.active && !!t.settings.kitchen?.key && !!k && safeEqual(String(t.settings.kitchen.key), String(k));

const unpaidOnline = (o) => o.payment_status !== 'paid' && ['payment_link', 'stripe', 'online_checkout'].includes(o.payment_method);

/** The open tickets, oldest first (last 36 hours). */
export function kitchenTickets(tenantId) {
  const rows = getDb().prepare(`SELECT * FROM orders WHERE tenant_id = ? AND status IN (${OPEN.map(() => '?').join(',')}) AND created_at >= datetime('now', '-36 hours') ORDER BY id`).all(tenantId, ...OPEN);
  return rows.map((r) => {
    let items = [];
    try { items = JSON.parse(r.items) || []; } catch { /* keep empty */ }
    const notes = String(r.notes || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^\[payment proof/.test(l)).join('\n');
    return {
      id: r.id, ref: r.store_order_name || `#${r.id}`, status: r.status, fulfilment: r.fulfilment || 'pickup',
      name: String(r.customer_name || '').split(' ')[0] || 'Customer', slot: r.slot || null, address: r.fulfilment === 'delivery' ? r.address || '' : '',
      createdAt: `${String(r.created_at).replace(' ', 'T')}Z`, paid: r.payment_status === 'paid', awaitingPayment: unpaidOnline(r), payment: r.payment_method,
      items: items.map((i) => ({ qty: Number(i.quantity) || 1, title: String(i.baseTitle || i.title || ''), note: i.note || '' })),
      notes, total: Number(r.subtotal) || 0,
    };
  });
}

/** A tap on the tablet: move the order on, and tell the customer (unless switched off). */
export async function kitchenMove(tenant, orderId, status) {
  if (!NEXT[status]) return { ok: false, reason: 'Unknown step' };
  const o = getOrder(tenant.id, Number(orderId));
  if (!o || !OPEN.includes(o.status)) return { ok: false, reason: 'That order isn\'t open any more' };
  const after = updateOrder(tenant.id, o.id, { status });
  let told = false;
  if (tenant.settings.kitchen?.notify !== false && status !== 'completed' && !String(after.wa_id).startsWith('web:')) {
    told = await sendOrderUpdate(tenant, after).then((r) => r !== 'outside_window', () => false);
  }
  return { ok: true, status, told };
}

export function kitchenRouter() {
  const r = express.Router();
  const guard = (req, res, next) => {
    const t = getTenant(req.params.tenantId);
    if (!keyOk(t, req.query.k || req.get('x-kitchen-key'))) return res.status(404).type('text/plain').send('This kitchen link has expired. Open the new one from your dashboard (Orders → Kitchen screen).');
    req.tenant = t;
    next();
  };
  r.get('/kitchen/:tenantId', guard, (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').set('X-Robots-Tag', 'noindex');
    const S = req.tenant.settings;
    const cfg = { tenant: req.tenant.id, name: S.business?.name || req.tenant.name, sym: S.business?.currencySymbol || '£', color: /^#[0-9a-f]{3,8}$/i.test(S.storefront?.brandColor || '') ? S.storefront.brandColor : '#128c4a' };
    res.type('html').send(PAGE.replace('__CFG__', JSON.stringify(cfg).replace(/</g, '\\u003c')));
  });
  r.get('/kitchen/:tenantId/orders', guard, (req, res) => res.set('Cache-Control', 'no-store').json({ tickets: kitchenTickets(req.tenant.id), at: new Date().toISOString() }));
  r.post('/kitchen/:tenantId/orders/:orderId', guard, express.json({ limit: '1kb' }), async (req, res, next) => {
    try { const o = await kitchenMove(req.tenant, req.params.orderId, req.body?.status); res.status(o.ok ? 200 : 400).json(o); } catch (e) { next(e); }
  });
  return r;
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Kitchen</title><style>
:root{--c:#128c4a;--bg:#f3f4f6;--card:#fff;--ink:#111;--mute:#666;--warn:#b45309}
*{box-sizing:border-box}body{margin:0;font:16px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 16px;background:var(--c);color:#fff;position:sticky;top:0;z-index:2}
header h1{font-size:20px;margin:0;flex:1}header label{font-size:14px;display:flex;gap:6px;align-items:center}
#cols{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px;padding:12px}
.t{background:var(--card);border-radius:12px;padding:12px;border-top:8px solid #9ca3af;box-shadow:0 1px 3px rgba(0,0,0,.12)}
.t.new{border-top-color:#dc2626;animation:pulse 1.2s ease-in-out 3}.t.preparing{border-top-color:#f59e0b}.t.ready,.t.shipped{border-top-color:#16a34a}
@keyframes pulse{50%{box-shadow:0 0 0 6px rgba(220,38,38,.35)}}
.h{display:flex;justify-content:space-between;align-items:baseline;gap:8px}.ref{font-size:24px;font-weight:800}.age{color:var(--mute);font-size:14px}
.meta{margin:4px 0 8px;font-weight:600}.addr{color:var(--mute);font-size:14px}
ul{list-style:none;margin:0 0 8px;padding:0}li{padding:6px 0;border-top:1px dashed #ddd;font-size:19px}li b{display:inline-block;min-width:2.2em}
.n{display:block;background:#fef3c7;color:#92400e;border-radius:6px;padding:2px 6px;margin-top:3px;font-size:16px;font-weight:700}
.on{background:#fef3c7;color:#92400e;border-radius:8px;padding:6px 8px;white-space:pre-wrap;font-size:15px;margin-bottom:8px}
.pay{display:inline-block;font-size:13px;padding:2px 8px;border-radius:99px;background:#e5e7eb}.pay.no{background:#fee2e2;color:#991b1b;font-weight:700}
.b{display:flex;gap:8px;flex-wrap:wrap}button{font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px 14px;cursor:pointer;flex:1;min-height:52px}
.go{background:var(--c);color:#fff}.alt{background:#e5e7eb;color:#111;flex:0 0 auto}
#empty{text-align:center;color:var(--mute);padding:60px 16px;font-size:20px}#off{display:none;background:#fee2e2;color:#991b1b;padding:8px 16px;font-weight:600}
#start{position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:5}#start button{flex:0 0 auto;font-size:22px;padding:20px 30px;background:#fff}
#tk{display:none}
@media print{@page{size:80mm auto;margin:3mm}body{background:#fff}header,#cols,#empty,#off,#start{display:none!important}#tk{display:block;width:74mm;font:13px/1.3 monospace;color:#000}
#tk h2{font-size:20px;margin:0 0 4px}#tk .l{border-top:1px dashed #000;padding:3px 0;font-size:15px}#tk .n{background:none;color:#000;border:1px solid #000;padding:1px 3px;font-size:13px}#tk .on{background:none;color:#000;border:1px solid #000}}
</style></head><body>
<header><h1 id="nm">Kitchen</h1><label><input type="checkbox" id="ap"> Auto-print new orders</label><label><input type="checkbox" id="snd" checked> Sound</label></header>
<div id="off">⚠️ Can't reach the server – retrying…</div><div id="cols"></div><div id="empty">No open orders right now. New ones appear here with a beep. 🍳</div><div id="tk"></div>
<div id="start"><button id="sb">Tap to start the kitchen screen 🔔</button></div>
<script>
var C=__CFG__;document.documentElement.style.setProperty('--c',C.color);document.getElementById('nm').textContent='🍳 '+C.name+' – kitchen';document.title=C.name+' – kitchen';
var K=new URLSearchParams(location.search).get('k')||'',seen=null,tickets=[],ac=null,store={get:function(k){try{return localStorage.getItem(k)}catch(e){return null}},set:function(k,v){try{localStorage.setItem(k,v)}catch(e){}}};
var ap=document.getElementById('ap'),snd=document.getElementById('snd');ap.checked=store.get('kap')==='1';snd.checked=store.get('ksnd')!=='0';ap.onchange=function(){store.set('kap',ap.checked?'1':'0')};snd.onchange=function(){store.set('ksnd',snd.checked?'1':'0')};
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function beep(){if(!snd.checked)return;try{ac=ac||new(window.AudioContext||window.webkitAudioContext)();[0,.25,.5].forEach(function(d){var o=ac.createOscillator(),g=ac.createGain();o.frequency.value=880;o.connect(g);g.connect(ac.destination);g.gain.setValueAtTime(.25,ac.currentTime+d);g.gain.exponentialRampToValueAtTime(.001,ac.currentTime+d+.2);o.start(ac.currentTime+d);o.stop(ac.currentTime+d+.22)})}catch(e){}}
function age(t){var m=Math.max(0,Math.round((Date.now()-Date.parse(t))/60000));return m<1?'just now':m<60?m+' min':Math.floor(m/60)+'h '+(m%60)+'m'}
function money(n){return C.sym+Number(n||0).toFixed(2)}
function how(t){return (t.fulfilment==='delivery'?'🚚 Delivery':t.fulfilment==='dine_in'?'🍽️ Table':'🛍️ Collection')+(t.slot?' · 🕒 '+esc(t.slot):'')}
function payTag(t){return t.awaitingPayment?'<span class="pay no">NOT PAID YET</span>':t.paid?'<span class="pay">Paid</span>':'<span class="pay">'+esc(t.payment==='cod'?'Pay on '+(t.fulfilment==='delivery'?'delivery':'collection'):t.payment==='bank_transfer'?'Bank transfer':'Unpaid')+'</span>'}
function items(t){return t.items.map(function(i){return '<li><b>'+i.qty+'×</b>'+esc(i.title)+(i.note?'<span class="n">📝 '+esc(i.note)+'</span>':'')+'</li>'}).join('')}
function buttons(t){var b=[];if(['pending','new','confirmed'].indexOf(t.status)>=0)b.push('<button class="go" data-s="preparing" data-id="'+t.id+'">▶ Start</button>');
 if(['pending','new','confirmed','preparing'].indexOf(t.status)>=0)b.push(t.fulfilment==='delivery'?'<button class="go" data-s="shipped" data-id="'+t.id+'">🚚 Out for delivery</button>':'<button class="go" data-s="ready" data-id="'+t.id+'">✅ Ready</button>');
 if(['ready','shipped'].indexOf(t.status)>=0)b.push('<button class="go" data-s="completed" data-id="'+t.id+'">✔ Done</button>');
 b.push('<button class="alt" data-p="'+t.id+'">🖨️</button>');return b.join('')}
function cls(s){return ['pending','new','confirmed'].indexOf(s)>=0?'new':s}
function render(){var el=document.getElementById('cols');document.getElementById('empty').style.display=tickets.length?'none':'';
 el.innerHTML=tickets.map(function(t){return '<div class="t '+cls(t.status)+'"><div class="h"><span class="ref">'+esc(t.ref)+'</span><span class="age">'+age(t.createdAt)+'</span></div><div class="meta">'+esc(t.name)+' · '+how(t)+'</div>'+(t.address?'<div class="addr">'+esc(t.address)+'</div>':'')+'<ul>'+items(t)+'</ul>'+(t.notes?'<div class="on">'+esc(t.notes)+'</div>':'')+'<p>'+payTag(t)+' <b>'+money(t.total)+'</b></p><div class="b">'+buttons(t)+'</div></div>'}).join('')}
function ticket(t){document.getElementById('tk').innerHTML='<h2>'+esc(t.ref)+'</h2><div>'+esc(C.name)+'</div><div>'+new Date(t.createdAt).toLocaleString('en-GB',{hour:'2-digit',minute:'2-digit',day:'numeric',month:'short'})+'</div><div><b>'+esc(t.name)+'</b> · '+how(t)+'</div>'+(t.address?'<div>'+esc(t.address)+'</div>':'')+t.items.map(function(i){return '<div class="l"><b>'+i.qty+'×</b> '+esc(i.title)+(i.note?'<br><span class="n">📝 '+esc(i.note)+'</span>':'')+'</div>'}).join('')+(t.notes?'<div class="on">'+esc(t.notes)+'</div>':'')+'<div class="l"><b>Total '+money(t.total)+'</b> – '+(t.awaitingPayment?'NOT PAID YET':t.paid?'PAID':esc(t.payment==='cod'?'TO PAY':'UNPAID'))+'</div>';window.print()}
var queue=[];function printNext(){if(!queue.length)return;var t=queue.shift();ticket(t);setTimeout(printNext,1500)}
function load(){fetch('/kitchen/'+encodeURIComponent(C.tenant)+'/orders?k='+encodeURIComponent(K),{cache:'no-store'}).then(function(r){if(r.status===404){location.reload();return null}if(!r.ok)throw new Error(r.status);return r.json()}).then(function(j){if(!j)return;document.getElementById('off').style.display='none';
 var fresh=j.tickets.filter(function(t){return seen&&!seen[t.id]});tickets=j.tickets;var s={};tickets.forEach(function(t){s[t.id]=1});if(seen&&fresh.length){beep();if(ap.checked){queue=queue.concat(fresh);printNext()}}seen=s;render()}).catch(function(){document.getElementById('off').style.display='block'})}
document.addEventListener('click',function(e){var b=e.target.closest('button[data-s]');if(b){b.disabled=true;fetch('/kitchen/'+encodeURIComponent(C.tenant)+'/orders/'+b.dataset.id+'?k='+encodeURIComponent(K),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:b.dataset.s})}).then(function(){load()},function(){b.disabled=false});return}
 var p=e.target.closest('button[data-p]');if(p){var t=tickets.filter(function(x){return String(x.id)===p.dataset.p})[0];if(t)ticket(t)}});
document.getElementById('sb').onclick=function(){document.getElementById('start').style.display='none';try{ac=new(window.AudioContext||window.webkitAudioContext)()}catch(e){}if(navigator.wakeLock)navigator.wakeLock.request('screen').catch(function(){})};
load();setInterval(load,8000);setInterval(render,30000);
</script></body></html>`;
