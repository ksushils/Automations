import { platformHelpRouter } from './platformHelp.js';
import express from 'express';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { getDb } from './db.js';
import { getTenant } from './tenants.js';
import { getRates, FREE_SERVICE_PER_MONTH, RATES_CHECKED_ON } from './metaPricing.js';
import { sendEmail } from './email.js';
import { rateLimit } from './routes/web.js';
import { COMPARISONS, comparison, CHECKED_ON } from './compare.js';
import { instantDemoRouter } from './instantDemo.js';
import { feeCheckerRouter } from './feeChecker.js';
import { scenariosRouter } from './scenarios.js';
import { redirectsOn, redirectTarget } from './marketingRedirects.js';

/*
 * The public marketing website: home, pricing, takeaways, the WhatsApp cost calculator and "book a demo".
 * Server-rendered HTML (no JavaScript needed to read it) so search engines and AI assistants can index it.
 * Brand, contact details and the homepage chat come from the super admin Setup tab.
 */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const brand = () => config.productName || 'Karat IT';
const url = (path = '/') => `${config.publicUrl}${path}`;
const BUILT = new Date().toISOString().slice(0, 10);
const legal = () => ({
  company: process.env.LEGAL_COMPANY_NAME || '',
  number: process.env.LEGAL_COMPANY_NUMBER || '',
  address: process.env.LEGAL_ADDRESS || '',
});

export const PAGES = [
  { path: '/', title: () => `WhatsApp and website AI assistant for UK small businesses | ${brand()}`, description: 'Answer customer questions, take orders and recover abandoned carts on WhatsApp and your website. Set up for you in a day.' },
  { path: '/pricing', title: () => `Pricing | ${brand()}`, description: "Free website chat plan, paid plans from £29 a month with no set-up fee on Starter and Pro. A clear explanation of Meta's own per-message fees, so there are no surprises." },
  { path: '/try', title: () => `Try your own assistant free | ${brand()}`, description: 'Type your website and chat with your own AI assistant in about a minute. Free, no sign-up.' },
  { path: '/commission-calculator', title: () => 'Delivery app commission calculator (UK)', description: 'See what Just Eat, Deliveroo and Uber Eats take each month, and what you would keep by taking regular orders directly.' },
  ...['cafes', 'florists', 'garages', 'cleaners', 'shops', 'clinics'].map((k) => ({ path: `/for-${k}`, title: () => `${k[0].toUpperCase() + k.slice(1)} | ${brand()}`, description: `${brand()} for ${k}: answers, orders and bookings on your website and WhatsApp.` })),
  { path: '/takeaways', title: () => `WhatsApp ordering for UK takeaways | ${brand()}`, description: 'Take orders and answer questions on WhatsApp automatically. No commission per order, unlike the delivery apps.' },
  { path: '/whatsapp-cost-calculator', title: () => 'WhatsApp Business API cost calculator (UK, 2026)', description: 'Work out what Meta will charge you per month. Current UK rates, free service-message allowance included.' },
  { path: '/whatsapp-fee-checker', title: () => 'WhatsApp fee checker: how much is your provider adding? (UK)', description: "See how much your WhatsApp platform adds on top of Meta's own UK message fees, per month and per year: markups, per-message fees and per-user fees." },
  { path: '/trades', title: () => `AI receptionist for plumbers, electricians and trades | ${brand()}`, description: 'Answers enquiries on your website and WhatsApp, takes the job details one question at a time, checks your area, flags emergencies and turns photos into draft quotes you approve.' },
  { path: '/salons', title: () => `Chat bookings for hair, beauty and barbers | ${brand()}`, description: 'Customers book from your real free times in the chat, choose their stylist, get reminders and a "book again" nudge. Answers price-list questions exactly as you list them.' },
  { path: '/examples', title: () => `See it handle real situations | ${brand()}`, description: 'An emergency call-out, a photo quote, a booking and more – played through the real assistant with a sample business, plus what your team receives.' },
  { path: '/demo', title: () => `Book a demo | ${brand()}`, description: `Book 20 minutes. We load your website into ${brand()} live on the call and you ask it what your customers ask you.` },
  ...COMPARISONS.map((c) => ({ path: `/${c.slug}`, title: () => c.title(brand()), description: c.description })),
];
const page = (path) => PAGES.find((p) => p.path === path);

// Same look as the Karat Growth site (growth.karatit.com): white background, blue accents, system fonts, 16px radius, soft shadows.
// --mute / --card / --soft / --brand2 / --warn are kept as aliases because the /try, /examples and fee-checker pages use them.
const CSS = `:root{--ink:#0f1b2d;--muted:#55627a;--mute:#55627a;--line:#e3e8f0;--bg:#f4f7fb;--bg2:#f4f7fb;--card:#fff;--brand:#0b5fff;--brand2:#0848c7;--brand-ink:#fff;--soft:#e7efff;--accent:#ff7a1a;--ok:#067647;--warn:#b42318;--night:#0b1830;--r:16px;--shadow:0 1px 2px rgba(15,27,45,.05),0 12px 32px rgba(15,27,45,.08)}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;font:17px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#fff;color:var(--ink);-webkit-font-smoothing:antialiased}
a{color:var(--brand)}img{max-width:100%}.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--brand);color:var(--brand-ink)!important;border-radius:12px;padding:12px 20px;font:inherit;font-weight:700;font-size:16px;line-height:1.2;text-decoration:none;border:0;cursor:pointer;transition:background .15s,box-shadow .15s}
.btn:hover{background:var(--brand2);box-shadow:0 6px 18px rgba(11,95,255,.22)}.btn:focus-visible{outline:3px solid #9cc0ff;outline-offset:2px}
.btn.small{padding:9px 16px;font-size:15px}.btn.ghost,.btn.alt{background:#fff;color:var(--ink)!important;border:1.5px solid var(--line)}.btn.ghost:hover,.btn.alt:hover{border-color:var(--brand);background:#fff;box-shadow:none}
p .btn{margin:4px 6px 4px 0}
.kicker{display:inline-block;font-weight:700;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--brand);background:var(--soft);padding:5px 10px;border-radius:999px;margin:0 0 4px}
h1{font-size:clamp(32px,5vw,52px);line-height:1.08;margin:0 0 16px;letter-spacing:-.025em}h2{font-size:clamp(26px,3.4vw,36px);line-height:1.15;margin:0 0 12px;letter-spacing:-.02em}h3{font-size:19px;margin:0 0 6px}
.lead{font-size:clamp(18px,2vw,20px);color:var(--muted);max-width:720px;margin:0 0 24px}.mute{color:var(--muted)}
section{padding:64px 0}main>section:nth-of-type(even):not([style]):not(.hero){background:var(--bg2)}
section.hero{background:linear-gradient(180deg,#f0f5ff 0%,#fff 100%);padding:64px 0 48px}
section.hero.video{position:relative;overflow:hidden;background:var(--night);color:#fff;padding:96px 0 88px;isolation:isolate}
.hero-media{position:absolute;inset:0;z-index:-2}.hero-media img,.hero-media video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:60% 45%}
.hero-media video{opacity:0;transition:opacity .8s ease}.hero-media video.on{opacity:1}
.hero-shade{position:absolute;inset:0;z-index:-1;background:linear-gradient(90deg,rgba(11,24,48,.94) 0%,rgba(11,24,48,.86) 45%,rgba(11,24,48,.55) 75%,rgba(11,24,48,.35) 100%)}
.hero.video h1{color:#fff;max-width:760px;text-shadow:0 1px 2px rgba(0,0,0,.25)}.hero.video .lead{color:#dbe4f3;max-width:680px}.hero.video .kicker{background:rgba(255,255,255,.14);color:#fff}
.hero.video .after a{color:#fff;font-weight:600}.hero.video .after .mute{color:#c9d5ea}
.tryform{background:#fff;color:var(--ink);border:1px solid var(--line);border-radius:20px;padding:20px;max-width:640px;margin-top:24px;box-shadow:var(--shadow)}.tlabel{display:block;font-size:17px;margin-bottom:10px}
.trow{display:flex;gap:8px;flex-wrap:wrap}.trow input{flex:1;min-width:200px;padding:12px 14px;border:1.5px solid var(--line);border-radius:12px;font:inherit}.trow input:focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px rgba(11,95,255,.15)}
.strip{border-bottom:1px solid var(--line);background:#fff}.strip ul{list-style:none;margin:0 auto;display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:18px 20px}
.strip li{display:flex;gap:10px;align-items:center;font-weight:700;font-size:15px}.strip svg{width:22px;height:22px;color:var(--brand);flex:none}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:18px}.grid.three{grid-template-columns:repeat(3,1fr)}@media (max-width:900px){.grid.three{grid-template-columns:1fr 1fr}}@media (max-width:600px){.grid.three{grid-template-columns:1fr}}
.card{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:22px;box-shadow:var(--shadow)}.card p{margin:0;color:var(--muted)}.card p+p{margin-top:10px}
.card .ic{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:12px;background:var(--soft);color:var(--brand);margin-bottom:12px}.card .ic svg{width:24px;height:24px}
.card.pain{border-left:4px solid var(--accent)}
ol.steps{list-style:none;padding:0;margin:24px 0 0;counter-reset:s;display:grid;gap:18px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}
ol.steps li{counter-increment:s;position:relative;background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:22px;box-shadow:var(--shadow)}
ol.steps li::before{content:counter(s);display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:var(--brand);color:#fff;font-weight:800;margin-bottom:12px}
ul.ticks{padding:0;list-style:none;margin:16px 0;display:grid;gap:12px}ul.ticks li{padding-left:32px;position:relative}
ul.ticks li::before{content:"✓";position:absolute;left:0;top:2px;width:22px;height:22px;border-radius:50%;background:#e3f4ea;color:var(--ok);font-weight:800;font-size:13px;display:grid;place-items:center}
ul.plain{padding-left:20px;margin:0;display:grid;gap:10px}ul.plain li::marker{color:var(--brand)}
.callout{background:#f4f8ff;border:1px solid #cfe0ff;border-left:4px solid var(--brand);border-radius:var(--r);padding:28px}.callout p:last-child{margin-bottom:0}
.final{background:var(--night);color:#fff;border-radius:24px;padding:44px 40px;text-align:center}.final h2{color:#fff}.final .lead{color:#c4d0e6;margin-left:auto;margin-right:auto}.final .mute{color:#c4d0e6}.final .mute a{color:#fff}
.faq{max-width:860px}.faq details{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin:10px 0}.faq details[open]{box-shadow:var(--shadow)}.faq summary{font-weight:700;cursor:pointer}.faq p{margin:10px 0 0;color:var(--muted)}
table{width:100%;border-collapse:separate;border-spacing:0;background:#fff;font-size:15px}th,td{padding:12px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}tbody tr:last-child>*{border-bottom:0}
thead th{background:var(--bg2);font-size:14px;color:var(--ink)}tbody th{font-size:14px;color:var(--muted);font-weight:600}
.tablewrap{overflow-x:auto;border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow);background:#fff}
.price{font-size:34px;font-weight:800;letter-spacing:-.03em;color:var(--ink)}.pill{display:inline-block;font-weight:700;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--brand);background:var(--soft);border-radius:999px;padding:5px 10px}
label{display:block;font-size:15px;font-weight:600;margin:14px 0 4px}input,select,textarea{width:100%;padding:12px;border:1.5px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);font:inherit}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px rgba(11,95,255,.15)}
.big{font-size:44px;font-weight:800;letter-spacing:-.03em;margin:0}.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
@media (max-width:980px){.strip ul{grid-template-columns:1fr 1fr}}
@media (max-width:640px){body{font-size:16px}section{padding:44px 0}section.hero{padding:36px 0 32px}section.hero.video{padding:56px 0 48px}
.hero-shade{background:linear-gradient(180deg,rgba(11,24,48,.82) 0%,rgba(11,24,48,.9) 100%)}.final{padding:30px 20px}.strip ul{grid-template-columns:1fr;gap:8px;padding:14px 20px}.trow .btn{width:100%}}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}.hero-media video{display:none}.btn{transition:none}}`;

/*
 * The Karat Growth header and footer (growth.karatit.com), so the two sites feel like one: every link goes back to the
 * marketing site (MARKETING_SITE_URL), except the "AI assistant" section bar's local pages (/try, /examples, /signup, log in).
 * Markup and CSS copied from demo-engine/src/routes/onesite/layout.js (shell, ONE_CSS) and src/routes/trades.js (CSS).
 * GROWTH_NAV (src/growthNav.json) is generated from demo-engine/src/sectors.js. To regenerate, from this folder:
 *   node -e "import('file:///<path>/demo-engine/src/sectors.js').then(({GROUPS,sectorsInGroup})=>require('fs').writeFileSync('src/growthNav.json',JSON.stringify({_source:'demo-engine/src/sectors.js (GROUPS, sectorsInGroup: status !== hidden). Regenerate: see the comment above GROWTH_NAV in src/site.js.',groups:Object.entries(GROUPS).map(([key,g])=>({key,name:g.name,sectors:sectorsInGroup(key).map(x=>({slug:x.slug,name:x.name}))}))},null,2)+'\\n'))"
 */
const GROWTH_NAV = JSON.parse(fs.readFileSync(new URL('./growthNav.json', import.meta.url), 'utf8')).groups;
const GROWTH_BRAND = 'Karat Growth';
const growth = (p = '/') => `${config.marketingSiteUrl || 'https://growth.karatit.com'}${p}`;
const GROWTH_PRODUCTS = [['/websites', 'Websites & Google'], ['/missed-calls', 'Missed calls & reviews'], ['/ai-assistant', 'AI assistant'], ['/whatsapp-ordering', 'WhatsApp ordering'], ['/seo', 'SEO for any website']];
const GROWTH_TOOLS = [['/scan', 'Free business check'], ['/tools/whatsapp-cost-calculator', 'WhatsApp cost calculator'], ['/tools/commission-calculator', 'Takeaway commission calculator'], ['/tools/whatsapp-fee-checker', 'WhatsApp fee checker']];
export const LOGIN_PATH = '/admin/'; // the dashboard asks for the shop's admin key

/** Header, section bar and footer CSS. Self-contained (also injected into /signup, whose own stylesheet styles .btn differently). */
export const CHROME_CSS = `header.top{position:sticky;top:0;z-index:20;background:rgba(255,255,255,.94);backdrop-filter:saturate(1.4) blur(8px);border-bottom:1px solid #e3e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.5}
header.top .wrap,.secbar .wrap,footer.gf .wrap{max-width:1120px;margin:0 auto;padding:0 20px}
.top .wrap{display:flex;align-items:center;gap:16px;min-height:64px}
.top .logo{font-weight:800;font-size:19px;color:#0f1b2d;text-decoration:none;letter-spacing:-.01em;display:flex;align-items:center;gap:9px}.top .logo span{line-height:1.1}
.top .logo i{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:9px;background:#0b5fff;color:#fff;font-style:normal;font-size:15px;flex:none}
.top .logo small{display:block;font-size:11px;font-weight:600;color:#55627a;letter-spacing:.02em;line-height:1}
nav.main{margin-left:auto;display:flex;gap:22px;align-items:center}nav.main a{color:#0f1b2d;text-decoration:none;font-weight:600;font-size:15px}nav.main a:hover{color:#0b5fff}
nav.main details{position:relative}nav.main summary{list-style:none;cursor:pointer;font-weight:600;font-size:15px;padding:6px 0;color:#0f1b2d}nav.main summary::-webkit-details-marker{display:none}
nav.main summary:after{content:"";display:inline-block;margin-left:6px;border:4px solid transparent;border-top-color:currentColor;transform:translateY(2px)}
nav.main .panel{position:absolute;top:38px;left:-16px;background:#fff;border:1px solid #e3e8f0;border-radius:16px;box-shadow:0 1px 2px rgba(15,27,45,.05),0 12px 32px rgba(15,27,45,.08);padding:16px;min-width:240px;display:grid;gap:8px;z-index:40}
nav.main .panel a{font-weight:600;font-size:15px}nav.main .mega{grid-template-columns:repeat(4,minmax(150px,1fr));min-width:720px;left:-120px;gap:18px}
.mega b{display:block;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:#55627a;margin-bottom:6px}.mega a{display:block;font-weight:500!important;font-size:14px!important;margin:3px 0}
.top .btn,.secbar .btn{display:inline-flex;align-items:center;gap:8px;width:auto;margin:0;background:#0b5fff;color:#fff!important;border-radius:12px;padding:12px 20px;font-weight:700;text-decoration:none;border:0;font-size:16px;line-height:1.2;box-shadow:none}
.top .btn:hover,.secbar .btn:hover{background:#0848c7}
details.menu{display:none;margin-left:auto}details.menu summary{list-style:none;cursor:pointer;font-weight:700;padding:8px 12px;border:1.5px solid #e3e8f0;border-radius:10px;color:#0f1b2d}details.menu summary::-webkit-details-marker{display:none}
details.menu[open] .drop{position:absolute;left:0;right:0;top:64px;background:#fff;border-bottom:1px solid #e3e8f0;padding:12px 20px 18px;display:grid;gap:12px;max-height:calc(100vh - 64px);overflow-y:auto}
details.menu .drop a{font-weight:600;color:#0f1b2d;text-decoration:none;font-size:17px}
details.menu .drop details summary{font-weight:700;font-size:17px;cursor:pointer;border:0;padding:0}details.menu .drop details div{display:grid;gap:8px;padding:8px 0 4px 12px}
.secbar{background:#f4f8ff;border-bottom:1px solid #dbe6ff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.3}
.secbar .wrap{position:relative;display:flex;align-items:center;gap:6px;min-height:48px;overflow-x:auto;white-space:nowrap;scrollbar-width:none;-webkit-overflow-scrolling:touch}.secbar .wrap::-webkit-scrollbar{display:none}.secbar .wrap:after{content:"";flex:0 0 4px}
.secbar b{font-size:14px;font-weight:800;color:#0f1b2d;margin-right:10px;display:flex;align-items:center;gap:7px;flex:none}.secbar b:before{content:"";width:8px;height:8px;border-radius:50%;background:#0b5fff}
.secbar a{flex:none;color:#33415c;text-decoration:none;font-weight:600;font-size:14px;padding:6px 10px;border-radius:8px}.secbar a:hover{color:#0b5fff;background:#e7efff}
.secbar a[aria-current]{color:#0b5fff;background:#e7efff}.secbar .btn{margin-left:auto;padding:8px 14px;font-size:14px;border-radius:10px}.secbar .btn[aria-current]{background:#0848c7;color:#fff}
footer.gf{border-top:1px solid #e3e8f0;background:#fff;padding:32px 0 48px;color:#55627a;font-size:14px;line-height:1.7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
footer.gf .wrap{display:grid;grid-template-columns:1.4fr 1fr 1fr 1fr;gap:20px}footer.gf a{color:#55627a}footer.gf b{color:#0f1b2d}
@media (max-width:900px){nav.main{display:none}details.menu{display:block}footer.gf .wrap{grid-template-columns:1fr 1fr}}
@media (max-width:600px){footer.gf .wrap{grid-template-columns:1fr}.secbar .wrap{padding:0 14px}}`;

const SECTION_LINKS = () => [[growth('/ai-assistant'), 'Overview', ['/']], ['/try', 'Try it free', ['/try']], ['/examples', 'Examples', ['/examples']], [growth('/pricing#assistant'), 'Pricing', ['/pricing']], [LOGIN_PATH, 'Log in', []]];

/** { header, footer } of the shared Karat Growth chrome for a page at `path` on this app. */
export function growthChrome(path) {
  const e = esc;
  const panel = (items) => `<div class="panel">${items.map(([h, l]) => `<a href="${e(growth(h))}">${e(l)}</a>`).join('')}</div>`;
  const mega = `<div class="panel mega">${GROWTH_NAV.map((g) => `<div><b>${e(g.name)}</b>${g.sectors.map((x) => `<a href="${e(growth(`/for/${x.slug}`))}">${e(x.name)}</a>`).join('')}</div>`).join('')}<div style="grid-column:1/-1"><a href="${e(growth('/for'))}">See all business types →</a></div></div>`;
  const cur = (paths) => (paths.includes(path) ? ' aria-current="page"' : '');
  const header = `<header class="top"><div class="wrap"><a class="logo" href="${e(growth('/'))}"><i aria-hidden="true">K</i><span>${GROWTH_BRAND}<small>by Karat IT</small></span></a>
<nav class="main" aria-label="Main">
<details data-menu><summary>Who we help</summary>${mega}</details>
<details data-menu><summary>What we do</summary>${panel(GROWTH_PRODUCTS)}</details>
<a href="${e(growth('/pricing'))}">Pricing</a>
<details data-menu><summary>Free tools</summary>${panel(GROWTH_TOOLS)}</details>
<a href="${e(growth('/contact'))}">Contact us</a>
<a class="btn" href="${e(growth('/scan'))}">Free check</a></nav>
<details class="menu"><summary>Menu</summary><div class="drop">
<details><summary>Who we help</summary><div>${GROWTH_NAV.map((g) => `<a href="${e(growth(`/for#${g.key}`))}">${e(g.name)}</a>`).join('')}<a href="${e(growth('/for'))}">All business types</a></div></details>
<details><summary>What we do</summary><div>${GROWTH_PRODUCTS.map(([h, l]) => `<a href="${e(growth(h))}">${e(l)}</a>`).join('')}</div></details>
<a href="${e(growth('/pricing'))}">Pricing</a>
<details><summary>Free tools</summary><div>${GROWTH_TOOLS.map(([h, l]) => `<a href="${e(growth(h))}">${e(l)}</a>`).join('')}</div></details>
<a href="${e(growth('/contact'))}">Contact us</a><a href="${e(growth('/scan'))}">Free check</a></div></details></div></header>
<nav class="secbar" aria-label="AI assistant"><div class="wrap"><b>AI assistant</b>${SECTION_LINKS().map(([h, l, on]) => `<a href="${e(h)}"${cur(on)}>${l}</a>`).join('')}<a class="btn" href="/signup"${cur(['/signup'])}>Start free</a></div></nav>`;
  const l = legal();
  const footer = `<footer class="gf"><div class="wrap"><div><b>${GROWTH_BRAND}</b><br>Websites, Google listings and AI assistants for UK small businesses.<br>${GROWTH_BRAND} is part of the <a href="https://karatit.com/">Karat IT group</a>.<br>
${l.company ? `${e(l.company)}${l.number ? `, company no. ${e(l.number)}` : ''}<br>` : ''}${l.address ? `${e(l.address)}<br>` : ''}</div>
<div><b>What we do</b><br>${GROWTH_PRODUCTS.map(([h, t]) => `<a href="${e(growth(h))}">${e(t)}</a>`).join('<br>')}<br><a href="${e(growth('/for'))}">Who we help</a><br><a href="${e(growth('/pricing'))}">Pricing</a></div>
<div><b>Help</b><br><a href="${e(growth('/faq'))}">FAQ</a><br><a href="${e(growth('/our-promises'))}">Our promises</a><br><a href="${e(growth('/compare'))}">Compare</a><br>${GROWTH_TOOLS.slice(1).map(([h, t]) => `<a href="${e(growth(h))}">${e(t)}</a>`).join('<br>')}<br><a href="${e(growth('/contact'))}">Contact us</a></div>
<div><b>AI assistant</b><br><a href="/try">Try it free</a><br><a href="/examples">Examples</a><br><a href="${LOGIN_PATH}">Log in</a><br><a href="/legal/privacy">Privacy</a><br><a href="/legal/terms">Terms</a><br><a href="/legal/dpa">Data processing agreement</a>${config.supportEmail ? `<br><a href="mailto:${e(config.supportEmail)}">${e(config.supportEmail)}</a>` : ''}</div></div></footer>`;
  return { header, footer };
}

/** /signup is a static page: put the same header, section bar and footer around it. */
export function withGrowthChrome(html, path) {
  const { header, footer } = growthChrome(path);
  return html.replace('</head>', `<style>${CHROME_CSS}</style></head>`).replace(/<body>/, `<body>\n${header}`).replace(/<\/main>/, `</main>\n${footer}\n<script src="/media/menus.js" defer></script>`);
}

const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="#0b5fff"/><path d="M22 16h7v13l11-13h8.5L36 30.5 49 48h-8.7l-9.4-13-1.9 2.2V48h-7z" fill="#fff"/></svg>')}`;

function faqLd(items) {
  return { '@type': 'FAQPage', mainEntity: items.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) };
}
const faqHtml = (items) => `<div class="faq">${items.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}</div>`;

function layout(path, body, { ld = [], title, description, noindex = false, extraHead = '' } = {}) {
  const p = page(path) || {};
  const t = title || p.title?.() || brand();
  const d = description || p.description || '';
  const l = legal();
  const org = { '@type': 'Organization', name: brand(), url: url('/'), ...(config.supportEmail ? { email: config.supportEmail } : {}), ...(config.contactPhone ? { telephone: config.contactPhone } : {}), ...(l.company ? { legalName: l.company } : {}), ...(l.address ? { address: l.address } : {}) };
  const graph = { '@context': 'https://schema.org', '@graph': [org, { '@type': 'WebSite', name: brand(), url: url('/') }, ...ld] };
  const chrome = growthChrome(path);
  const chat = ['/', '/examples', '/pricing'].includes(path) && siteChatTenant() ? `<script src="/chat-widget/${esc(siteChatTenant())}.js" async></script>` : '';
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t)}</title>
<meta name="description" content="${esc(d)}">
<link rel="canonical" href="${esc(url(path))}">
<meta name="robots" content="${noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large'}">
<meta property="og:type" content="website"><meta property="og:site_name" content="${esc(brand())}"><meta property="og:locale" content="en_GB">
<meta property="og:title" content="${esc(t)}"><meta property="og:description" content="${esc(d)}"><meta property="og:url" content="${esc(url(path))}">
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${esc(t)}"><meta name="twitter:description" content="${esc(d)}">
<meta name="theme-color" content="#0b5fff"><link rel="icon" href="${ICON}">
<script type="application/ld+json">${JSON.stringify(graph).replace(/</g, '\\u003c')}</script>
<style>${CSS}${CHROME_CSS}</style>${extraHead}
</head>
<body>
${chrome.header}
<main>${body}</main>
${chrome.footer}${chat}
<script src="/media/menus.js" defer></script>
<script>try{var rf=new URLSearchParams(location.search).get('ref');if(rf&&/^[A-Za-z0-9_-]{3,60}$/.test(rf))localStorage.setItem('wa_ref',JSON.stringify({c:rf,t:Date.now()}))}catch(e){}</script>
</body></html>`;
}

function siteChatTenant() {
  const id = config.siteChatTenant;
  if (!id) return null;
  const t = getTenant(id);
  return t?.active ? id : null;
}

const contactLine = () => [config.contactPhone && `<a href="tel:${esc(config.contactPhone.replace(/[^\d+]/g, ''))}">${esc(config.contactPhone)}</a>`, config.supportEmail && `<a href="mailto:${esc(config.supportEmail)}">${esc(config.supportEmail)}</a>`].filter(Boolean).join(' · ');

// ---------------- Home ----------------
const HOME_FAQ = [
  ['Will it say something stupid to my customers?', 'It answers from what you give it, and it is told to say "let me get someone" rather than guess. You see every conversation.'],
  ['Do I have to change how I work?', 'No. If you use the WhatsApp Business app on your phone, you keep using it. When you reply yourself, the assistant steps back.'],
  ['What does WhatsApp cost?', 'Meta charges you directly per message. Most small businesses land between £0 and £30 a month. Work out yours on the cost calculator.'],
  ['Can I turn it off?', 'Any time, from the dashboard, in one click.'],
];
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const TICK = svg('<path d="M20 6 9 17l-5-5"/>');
const CAL = svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>');
const TOOL = svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>');
const SHIELD = svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>');
const CHAT = svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>');
const BAG = svg('<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18M16 10a4 4 0 0 1-8 0"/>');
const CART = svg('<circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6"/>');
const BELL = svg('<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/>');
const MEGA = svg('<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>');
const USER = svg('<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>');
const ic = (i) => `<span class="ic">${i}</span>`;

// ---------------- Home page (hero video, moving phone, photos) ----------------
// Simple line icons (24×24, stroke = currentColor), drawn for this site.
const ICONS = {
  chat: '<path d="M21 12a8.5 8.5 0 0 1-12.4 7.5L3.5 21l1.4-4.7A8.5 8.5 0 1 1 21 12z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  bag: '<path d="M5 8h14l-1 12H6L5 8z"/><path d="M9 8V7a3 3 0 0 1 6 0v1"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  inbox: '<path d="M3 13l3-8h12l3 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M3 13h5l1.5 2.5h5L16 13h5"/>',
  cart: '<path d="M3 4h2l2.2 11h10.6L20 7H6.2"/><circle cx="9" cy="19.5" r="1.3"/><circle cx="17" cy="19.5" r="1.3"/>',
  truck: '<path d="M2.5 6h11v10h-11zM13.5 10h4l3 3.2V16h-7"/><circle cx="6.5" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
  megaphone: '<path d="M3 10.5v3l11 5.5V5L3 10.5z"/><path d="M17 9a4 4 0 0 1 0 6M6.5 14.5 8 20h3l-1-4.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.7 3.8 5.7 3.8 9s-1.2 6.3-3.8 9c-2.6-2.7-3.8-5.7-3.8-9S9.4 5.7 12 3z"/>',
  plug: '<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  shield: '<path d="M12 3l8 3v6c0 4.8-3.4 7.9-8 9-4.6-1.1-8-4.2-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
  pound: '<path d="M16.5 6.5A4 4 0 0 0 9 8.5V19M6 13h8M6 19h12"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
  pizza: '<path d="M12 21 3.5 6.5a14 14 0 0 1 17 0z"/><path d="M5.5 9.5a11 11 0 0 1 13 0"/><circle cx="12" cy="12" r="1.2"/><circle cx="9.5" cy="10.5" r=".8"/><circle cx="14" cy="15" r=".8"/>',
  wrench: '<path d="M14.5 5.5a4.5 4.5 0 0 0 4.9 6l-8.7 8.7a2.1 2.1 0 0 1-3-3l8.7-8.7a4.5 4.5 0 0 0-1.9-3z"/>',
  scissors: '<circle cx="6" cy="7" r="2.5"/><circle cx="6" cy="17" r="2.5"/><path d="M8.2 8.3 20 19M8.2 15.7 20 5"/>',
  coffee: '<path d="M4 9h12v4.5a6 6 0 0 1-12 0V9zM16 10h1.5a2.5 2.5 0 0 1 0 5H16M8 3.5v2.5M12 3.5v2.5"/>',
  flower: '<circle cx="12" cy="9" r="2.2"/><path d="M12 6.8C10 3 6.5 5 8.3 8.2 4.5 8 4.8 12 8.4 11.6 7 15 10.5 16 12 13c1.5 3 5 2 3.6-1.4 3.6.4 3.9-3.6.1-3.4C17.5 5 14 3 12 6.8zM12 15v6M9 21h6"/>',
  car: '<path d="M4 16v-3.5L6 7.5A2 2 0 0 1 7.9 6h8.2A2 2 0 0 1 18 7.5l2 5V16zM4 16v2.5M20 16v2.5M4 12.5h16"/><circle cx="8" cy="14.3" r=".9"/><circle cx="16" cy="14.3" r=".9"/>',
  clean: '<path d="M8 3h5v4H8zM7 7h7l1 4v9a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-9l1-4zM13 3l4 1.5M18 9l1.5-1M18.5 12h2"/>',
  store: '<path d="M4 9 5.2 4h13.6L20 9M4 9v11h16V9M4 9c0 1.7 1.3 3 3 3s2.7-1.3 2.7-3c0 1.7 1.2 3 2.3 3s2.3-1.3 2.3-3c0 1.7 1 3 2.7 3s3-1.3 3-3M10 20v-5h4v5"/>',
  clinic: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M12 8v8M8 12h8"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5h4"/>',
  lang: '<path d="M4 5h9M8.5 3v2M6 5c.5 3 2.5 5.5 6 7M11 5c-.8 3.5-3 6-6 7.5M13 21l4-9 4 9M14.4 18h5.2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  send: '<path d="M4 12 20 4l-4 16-4-6-8-2z"/><path d="M12 14l8-10"/>',
  zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 21V5M8 7h7"/>',
  calc: '<rect x="5" y="3" width="14" height="18" rx="2.5"/><path d="M8.5 7h7M8.5 11h.01M12 11h.01M15.5 11h.01M8.5 14.5h.01M12 14.5h.01M15.5 14.5h.01M8.5 18h7"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  play: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n] || ''}</svg>`;


// Business types shown as photo cards and tiles on the home page (local pages here).
const MENU_WHO = [
  ['Food and drink', [['/takeaways', 'pizza', 'Takeaways', 'WhatsApp orders, no commission'], ['/for-cafes', 'coffee', 'Cafés and bakeries', 'Pre-orders and collection times']]],
  ['Shops', [['/for-shops', 'store', 'Independent shops', 'Products, stock and delivery questions'], ['/for-florists', 'flower', 'Florists', 'Orders and delivery dates']]],
  ['Services and bookings', [['/trades', 'wrench', 'Trades', 'Enquiries, call-outs and photo quotes'], ['/salons', 'scissors', 'Salons and barbers', 'Bookings from your real free times'], ['/for-clinics', 'clinic', 'Clinics', 'Appointments and questions'], ['/for-garages', 'car', 'Garages', 'MOT and service bookings'], ['/for-cleaners', 'clean', 'Cleaners', 'Quotes and regular cleans']]],
];

// Home-page-only styles, added after the shared CSS so they win on / and nowhere else.
const HOME_CSS = `svg.i{width:22px;height:22px;flex:none}
.kicker{display:inline-flex;align-items:center;gap:8px;padding:5px 12px}
h1{font-size:clamp(34px,5.2vw,58px);line-height:1.06;margin:14px 0 16px;letter-spacing:-.03em}h2{font-size:clamp(26px,3.6vw,40px);line-height:1.12}
.sub{color:var(--mute);max-width:680px;margin:0 auto 36px;font-size:18px}.center{text-align:center;margin-left:auto;margin-right:auto}
main>section:not(.alt):not(.band):not(.hero):not(.x){background:#fff}main>section.alt{background:var(--bg2)}section{padding:72px 0}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}@media (max-width:900px){.grid3{grid-template-columns:1fr}}
.card .ic{width:46px;height:46px;border-radius:13px}.card.lift{transition:transform .2s,box-shadow .2s}.card.lift:hover{transform:translateY(-4px);box-shadow:0 2px 4px rgba(15,27,45,.06),0 24px 48px -12px rgba(15,27,45,.18)}
.tile .ic{display:inline-grid;place-items:center;background:var(--soft);color:var(--brand);flex:none}
.btn{transition:background .2s,transform .2s,box-shadow .2s}
/* home: hero with a moving background */
.hero.vid{position:relative;isolation:isolate;overflow:hidden;background:var(--night);color:#fff;padding:84px 0 96px}
.hero.vid .wrap{display:grid;grid-template-columns:1.1fr .9fr;gap:48px;align-items:center}
.hero.vid h1{color:#fff;text-shadow:0 2px 24px rgba(0,0,0,.25)}.hero.vid .lead{color:#dbe4f5}.hero.vid .mute,.hero.vid .note{color:#b8c6df}.hero.vid .note a{color:#fff}
.hero.vid .kicker{background:rgba(255,255,255,.1);color:#d6e4ff;border:1px solid rgba(255,255,255,.18)}.hero.vid .kicker .dot{width:8px;height:8px;border-radius:50%;background:#3ddc84;box-shadow:0 0 0 0 rgba(61,220,132,.6);animation:ping 2s infinite}
.hero.vid .btn.alt{background:rgba(255,255,255,.08);color:#fff!important;border-color:rgba(255,255,255,.4)}
.hv{position:absolute;inset:0;z-index:-1;overflow:hidden;background:radial-gradient(120% 90% at 80% 10%,#123a8c 0%,#0b1830 55%,#070f20 100%)}
.hv video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity 1.2s ease}.hv video.on{opacity:.6}
.mock.photo{background-color:var(--night);background-position:center;background-size:cover;border:0;min-height:400px}.mock.photo::before{content:"";position:absolute;inset:0;background:linear-gradient(160deg,rgba(11,24,48,.05) 0%,rgba(11,24,48,.55) 100%)}.mock.photo>*{position:relative}
.pcards{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin-bottom:14px}.pcard{display:block;background:#fff;border:1px solid var(--line);border-radius:16px;overflow:hidden;text-decoration:none;color:var(--ink);box-shadow:var(--shadow);transition:transform .2s,box-shadow .2s}.pcard:hover{transform:translateY(-4px);box-shadow:0 24px 48px -12px rgba(15,27,45,.2)}
.pcard img{display:block;width:100%;height:150px;object-fit:cover;transition:transform .5s}.pcard:hover img{transform:scale(1.05)}.pcard>span{display:block;padding:12px 14px 14px}.pcard b{display:block;font-size:16px}.pcard em{display:block;font-style:normal;font-size:13px;color:var(--mute);line-height:1.4;margin-top:2px}
@media (max-width:980px){.pcards{grid-template-columns:repeat(3,1fr)}}@media (max-width:640px){.pcards{grid-template-columns:1fr 1fr}.pcard img{height:110px}.mock.photo{min-height:320px}}
.hv .gridbg{position:absolute;inset:-50px;background-image:radial-gradient(rgba(255,255,255,.09) 1px,transparent 1px);background-size:28px 28px;animation:drift 40s linear infinite}
.hv .orb{position:absolute;border-radius:50%;filter:blur(70px);opacity:.55}.hv .o1{width:520px;height:520px;background:#0b5fff;top:-160px;right:-80px;animation:orb1 18s ease-in-out infinite alternate}
.hv .o2{width:380px;height:380px;background:#1fbf6a;bottom:-180px;left:20%;opacity:.28;animation:orb2 22s ease-in-out infinite alternate}.hv .o3{width:300px;height:300px;background:#ff7a1a;top:30%;left:-120px;opacity:.18;animation:orb1 26s ease-in-out infinite alternate-reverse}
.hv .chip{position:absolute;bottom:-60px;display:flex;align-items:center;gap:8px;white-space:nowrap;padding:8px 14px;border-radius:14px;font-size:14px;color:rgba(255,255,255,.85);background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);backdrop-filter:blur(3px);animation:rise linear infinite}
.hv .chip svg{width:16px;height:16px;color:#7fb0ff}.hv .chip.me{background:rgba(31,191,106,.14);border-color:rgba(31,191,106,.3)}.hv .chip.me svg{color:#5fe39a}
.hv-shade{position:absolute;inset:0;background:linear-gradient(100deg,rgba(6,18,46,.92) 0%,rgba(8,30,80,.7) 48%,rgba(11,24,48,.15) 100%)}
@keyframes rise{0%{transform:translateY(0);opacity:0}8%{opacity:1}85%{opacity:1}100%{transform:translateY(-110vh);opacity:0}}
@keyframes drift{to{transform:translate(28px,28px)}}@keyframes orb1{to{transform:translate(-120px,80px) scale(1.15)}}@keyframes orb2{to{transform:translate(160px,-60px) scale(.9)}}
@keyframes ping{0%{box-shadow:0 0 0 0 rgba(61,220,132,.6)}80%,100%{box-shadow:0 0 0 10px rgba(61,220,132,0)}}
/* the phone in the hero */
.stage{position:relative;max-width:380px;margin-left:auto;width:100%}
.phone{background:#0d1117;border-radius:40px;padding:10px;box-shadow:0 40px 90px -20px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,.08) inset;color:var(--ink)}
.phone .scr{border-radius:31px;overflow:hidden;background:#efeae2;display:flex;flex-direction:column;height:560px}
.phone .bar{background:var(--wa);color:#fff;display:flex;gap:10px;align-items:center;padding:16px 14px 12px}.phone .bar .av{width:36px;height:36px;border-radius:50%;background:#fff;color:var(--wa);display:grid;place-items:center;font-weight:800}
.phone .bar b{display:block;font-size:15px;line-height:1.2}.phone .bar span{font-size:12px;opacity:.85}
.phone .msgs{flex:1;justify-content:flex-end;padding:14px 12px;display:flex;flex-direction:column;gap:8px;overflow:hidden;background-image:radial-gradient(rgba(0,0,0,.035) 1px,transparent 1px);background-size:14px 14px}
.m{max-width:84%;padding:8px 11px;border-radius:12px;font-size:14px;line-height:1.4;box-shadow:0 1px 1px rgba(0,0,0,.08);position:relative}.m small{display:block;text-align:right;font-size:10.5px;color:#667;margin-top:2px}
.m.u{align-self:flex-end;background:#d9fdd3;border-top-right-radius:4px}.m.b{align-self:flex-start;background:#fff;border-top-left-radius:4px}
.m .qb{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.m .qb span{border:1px solid #cfe3d7;color:var(--wa);border-radius:999px;padding:3px 10px;font-size:12.5px;font-weight:600;background:#f6fbf8}
.m .bill{border-top:1px dashed #ccd;margin-top:6px;padding-top:6px;display:grid;gap:1px;font-size:13px}.m .bill div{display:flex;justify-content:space-between;gap:16px}.m .bill .tot{font-weight:800;border-top:1px solid #e3e3e3;margin-top:3px;padding-top:3px}
.typing{align-self:flex-start;background:#fff;border-radius:12px;padding:10px 12px;display:none;gap:4px}.typing i{width:7px;height:7px;border-radius:50%;background:#9aa;animation:blink 1.2s infinite}.typing i:nth-child(2){animation-delay:.2s}.typing i:nth-child(3){animation-delay:.4s}
@keyframes blink{0%,60%,100%{opacity:.25;transform:none}30%{opacity:1;transform:translateY(-3px)}}
.phone .in{display:flex;gap:8px;align-items:center;padding:8px 10px;background:#f0f0f0}.phone .in div{flex:1;background:#fff;border-radius:20px;padding:9px 14px;font-size:13px;color:#889}.phone .in i{width:36px;height:36px;border-radius:50%;background:var(--wa);display:grid;place-items:center;color:#fff}.phone .in i svg{width:17px;height:17px}
.toast{position:absolute;display:flex;gap:10px;align-items:center;background:#fff;color:var(--ink);border-radius:14px;padding:10px 14px;box-shadow:0 20px 50px -12px rgba(0,0,0,.5);font-size:13.5px;line-height:1.3;animation:bob 6s ease-in-out infinite}
.toast b{display:block;font-size:14px}.toast span{color:var(--mute)}.toast .ic{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;flex:none}.toast .ic svg{width:18px;height:18px}
.toast.t1{left:-60px;top:-26px;z-index:2}.toast.t1 .ic{background:#dcfae6;color:var(--ok)}.toast.t2{right:-24px;bottom:-22px;animation-delay:-3s}.toast.t2 .ic{background:#fff1e6;color:var(--accent)}
@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
.js .phone .m,.js .phone .typing{display:none}.js .phone .m.show{display:block;animation:pop .35s ease-out}.js .phone .typing.show{display:flex}
@keyframes pop{from{opacity:0;transform:translateY(8px) scale(.97)}to{opacity:1;transform:none}}
/* home: strip, feature rows, mock-ups */
.strip{border-bottom:1px solid var(--line);background:#fff}.strip .wrap{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;padding:20px}.strip div{display:flex;gap:10px;align-items:center;font-weight:700;font-size:15px}.strip svg{width:24px;height:24px;color:var(--brand);flex:none}
.row{display:grid;grid-template-columns:1fr 1fr;gap:56px;align-items:center;padding:36px 0}.row.flip .txt{order:2}.row .txt p{color:var(--mute);font-size:18px}.row .txt ul.ticks{margin-top:14px}
.mock{background:linear-gradient(145deg,#eaf1ff,#f7f9fc);border:1px solid var(--line);border-radius:24px;padding:28px;position:relative;min-height:300px;display:grid;place-items:center;overflow:hidden}
.mock.warm{background:linear-gradient(145deg,#fff1e6,#fbf7f3)}.mock.green{background:linear-gradient(145deg,#e3f8ec,#f5faf7)}.mock.navy{background:linear-gradient(145deg,#0b1830,#16306b);border:0}
.win{background:#fff;border-radius:14px;box-shadow:var(--shadow);width:100%;max-width:420px;overflow:hidden}.win .tb{display:flex;gap:6px;padding:10px 12px;border-bottom:1px solid var(--line);background:#fafbfd}.win .tb i{width:10px;height:10px;border-radius:50%;background:#e3e8f0}.win .tb span{margin-left:10px;font-size:12px;color:var(--mute);background:#fff;border:1px solid var(--line);border-radius:6px;padding:0 10px}
.win .bd{padding:16px;display:grid;gap:10px}.bub{padding:9px 12px;border-radius:14px;font-size:14px;max-width:88%;line-height:1.45}.bub.q{justify-self:end;background:var(--brand);color:#fff;border-bottom-right-radius:4px}.bub.a{background:var(--bg2);border-bottom-left-radius:4px}
.src{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--ok);background:#dcfae6;border-radius:999px;padding:2px 9px;margin-top:6px;font-weight:600}.src svg{width:13px;height:13px}
.prods{display:grid;gap:10px;width:100%;max-width:400px}.prod{display:flex;gap:12px;align-items:center;background:#fff;border-radius:14px;padding:10px;box-shadow:var(--shadow)}.prod .th{width:54px;height:54px;border-radius:12px;display:grid;place-items:center;font-size:28px;flex:none}
.prod b{display:block;font-size:15px}.prod span{color:var(--mute);font-size:13px}.prod .add{margin-left:auto;background:var(--wa);color:#fff;border-radius:10px;padding:6px 12px;font-weight:700;font-size:13px}.prod .add.done{background:#dcfae6;color:var(--ok)}
.slots{background:#fff;border-radius:16px;box-shadow:var(--shadow);padding:18px;width:100%;max-width:400px}.slots h4{margin:0 0 4px;font-size:15px}.slots .d{color:var(--mute);font-size:13px;margin-bottom:12px}.slots .g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.slots .g span{border:1.5px solid var(--line);border-radius:10px;text-align:center;padding:8px 0;font-weight:700;font-size:14px}.slots .g span.on{background:var(--brand);border-color:var(--brand);color:#fff}.slots .g span.off{color:#b5bfcc;text-decoration:line-through}
.slots .ok{margin-top:12px;display:flex;gap:8px;align-items:center;background:#dcfae6;color:var(--ok);border-radius:10px;padding:8px 12px;font-size:13.5px;font-weight:600}.slots .ok svg{width:16px;height:16px}
.inbox{background:#fff;border-radius:16px;width:100%;max-width:420px;overflow:hidden;box-shadow:0 30px 60px -20px rgba(0,0,0,.5)}.inbox .h{padding:12px 16px;border-bottom:1px solid var(--line);font-weight:800;display:flex;justify-content:space-between}.inbox .h span{font-weight:600;color:var(--mute);font-size:13px}
.inbox .it{display:flex;gap:12px;align-items:center;padding:11px 16px;border-bottom:1px solid var(--line)}.inbox .it:last-child{border:0}.inbox .av{width:38px;height:38px;border-radius:50%;display:grid;place-items:center;font-weight:800;color:#fff;flex:none;font-size:14px}
.inbox .it b{display:block;font-size:14px}.inbox .it p{margin:0;font-size:13px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}.inbox .tag{margin-left:auto;font-size:11.5px;font-weight:700;border-radius:999px;padding:3px 9px;white-space:nowrap}
.tag.ai{background:var(--soft);color:var(--brand)}.tag.you{background:#fff1e6;color:#c2560a}.tag.ord{background:#dcfae6;color:var(--ok)}
/* who it's for */
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}.tile{display:flex;gap:12px;align-items:center;background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 16px;color:var(--ink);text-decoration:none;font-weight:700;transition:transform .2s,border-color .2s,box-shadow .2s}
.tile:hover{transform:translateY(-3px);border-color:#b9cffd;box-shadow:var(--shadow)}.tile .ic{width:42px;height:42px;border-radius:12px}.tile .ic svg{width:22px;height:22px}.tile em{display:block;font-style:normal;font-weight:500;font-size:13px;color:var(--mute)}
/* plans, dark band, final call */
.plans{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}.plan{background:#fff;border:1px solid var(--line);border-radius:20px;padding:24px;box-shadow:var(--shadow);display:flex;flex-direction:column;position:relative}
.plan.best{border:2px solid var(--brand)}.plan .flag{position:absolute;top:-12px;left:20px;background:var(--brand);color:#fff;font-size:12px;font-weight:800;border-radius:999px;padding:3px 10px}
.plan .amt{font-size:40px;font-weight:800;letter-spacing:-.03em;margin:4px 0}.plan .amt small{font-size:16px;color:var(--mute);font-weight:600}.plan p{color:var(--mute);font-size:15px;margin:0 0 14px;flex:1}
.band{background:var(--night);color:#dbe4f5;position:relative;overflow:hidden}.band h2{color:#fff}.band .orb{position:absolute;width:420px;height:420px;border-radius:50%;filter:blur(80px);background:#0b5fff;opacity:.35;right:-120px;top:-160px}
.band .wrap{position:relative;display:grid;grid-template-columns:1.2fr .8fr;gap:40px;align-items:center}.band .q{font-size:clamp(20px,2.4vw,26px);line-height:1.4;color:#fff;font-weight:600}
.final{background:linear-gradient(120deg,#0b5fff 0%,#0848c7 60%,#16306b 100%);color:#fff;border-radius:28px;padding:56px 40px;text-align:center;position:relative;overflow:hidden}.final h2{color:#fff}.final p{color:#dbe4f5;max-width:620px;margin:0 auto 24px;font-size:18px}
.final .btn{background:#fff;color:var(--brand)!important}.final .btn.alt{background:transparent;color:#fff!important;border-color:rgba(255,255,255,.5)}
.js .reveal{opacity:0;transform:translateY(22px);transition:opacity .7s ease,transform .7s ease}.js .reveal.in{opacity:1;transform:none}
@media (max-width:980px){.hero.vid .wrap,.row,.band .wrap{grid-template-columns:1fr}.row.flip .txt{order:0}.stage{margin:10px auto 0}.plans{grid-template-columns:1fr 1fr}.strip .wrap{grid-template-columns:1fr 1fr}.grid3{grid-template-columns:1fr}.toast.t1{left:-10px}.toast.t2{right:-6px}}
@media (max-width:640px){body{font-size:16px}section{padding:52px 0}.hero.vid{padding:52px 0 64px}.plans{grid-template-columns:1fr}.phone .scr{height:500px}.toast{display:none}.final{padding:40px 20px;border-radius:20px}.mock{padding:18px}.row{gap:24px;padding:20px 0}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.hv .chip{display:none}.js .reveal{opacity:1;transform:none}.js .phone .m,.js .phone .typing.show{display:block}}`;
// fades sections in as they scroll into view (everything shows straight away without JavaScript)
const REVEAL_JS = `<script>(function(){var r=[].slice.call(document.querySelectorAll('.reveal'));if('IntersectionObserver'in window){var io=new IntersectionObserver(function(es){es.forEach(function(x){if(x.isIntersecting){x.target.classList.add('in');io.unobserve(x.target)}})},{rootMargin:'0px 0px -8% 0px'});r.forEach(function(el){io.observe(el)})}else r.forEach(function(el){el.classList.add('in')})})()</script>`;
const HOME_HEAD = `<script>document.documentElement.className+=' js'</script><style>${HOME_CSS}</style>`;

// Behind the hero: a looping video (config.siteHeroVideo, a Pexels clip by default) under moving "messages".
// The video loads only on wider screens without data saver or reduced motion; phones get the animated background alone.
const HERO_CHIPS = [
  ['chat', 'Do you deliver to SW1?', 4, 19, -2], ['cart', 'New order · £22.50', 15, 23, -11, 'me'], ['clock', 'Are you open now?', 27, 21, -6],
  ['calendar', 'Table for 4 on Friday?', 38, 25, -16], ['check', 'Booked: Sat 10:30', 52, 20, -9, 'me'], ['chat', 'Is the blue one in stock?', 63, 24, -3],
  ['truck', 'Where is my order?', 74, 22, -14], ['bell', 'Reminder sent', 84, 19, -7, 'me'], ['lang', '¿Tenéis opciones veganas?', 9, 27, -20], ['pound', 'Paid by card ✓', 46, 26, -22, 'me'],
  ['wrench', 'Boiler leaking – today?', 90, 24, -18], ['person', 'Can I talk to someone?', 33, 28, -25],
];
const heroBg = () => `<div class="hv" aria-hidden="true">${config.siteHeroVideo ? `<video id="hvv" muted loop playsinline preload="none" data-src="${esc(config.siteHeroVideo)}"></video><script>(function(){var v=document.getElementById('hvv'),c=navigator.connection;if(innerWidth<760||(c&&c.saveData)||matchMedia('(prefers-reduced-motion: reduce)').matches)return;v.src=v.getAttribute('data-src');v.oncanplay=function(){v.classList.add('on')};var p=v.play();if(p&&p.catch)p.catch(function(){})})()</script>` : ''}<div class="orb o1"></div><div class="orb o2"></div><div class="orb o3"></div><div class="gridbg"></div>
${HERO_CHIPS.map(([ic, t, left, dur, delay, me]) => `<span class="chip${me ? ' me' : ''}" style="left:${left}%;animation-duration:${dur}s;animation-delay:${delay}s">${icon(ic)}${esc(t)}</span>`).join('')}
<div class="hv-shade"></div></div>`;

// The phone in the hero plays a short WhatsApp order, then starts again (static, all messages showing, without JavaScript).
const heroPhone = () => `<div class="stage">
<div class="toast t1"><span class="ic">${icon('cart')}</span><span><b>New order #1042</b><span>£22.50 · cash on delivery</span></span></div>
<div class="phone"><div class="scr">
<div class="bar"><span class="av">B</span><span><b>Bella's Pizza</b><span>online · replies instantly</span></span></div>
<div class="msgs" id="pmsgs">
<div class="m u">Hi! Do you deliver to SW1A 1AA? 🍕<small>19:02</small></div>
<div class="m b">Yes, we deliver to SW1 – £2.50, about 35 minutes. Want to see the menu?<div class="qb"><span>See the menu</span><span>Collect instead</span></div><small>19:02</small></div>
<div class="m u">2 Margheritas and a Coke please<small>19:03</small></div>
<div class="m b">Here's your basket:<div class="bill"><div><span>2 × Margherita</span><span>£18.00</span></div><div><span>1 × Coke</span><span>£2.00</span></div><div><span>Delivery</span><span>£2.50</span></div><div class="tot"><span>Total</span><span>£22.50</span></div></div><div class="qb"><span>Pay by card</span><span>Cash on delivery</span></div><small>19:03</small></div>
<div class="m u">Cash please 👍<small>19:03</small></div>
<div class="m b">✅ Order #1042 confirmed. It'll be with you around 19:40. I'll message you when it's on the way.<small>19:03</small></div>
<div class="typing"><i></i><i></i><i></i></div>
</div>
<div class="in"><div>Type a message</div><i>${icon('send')}</i></div>
</div></div>
<div class="toast t2"><span class="ic">${icon('zap')}</span><span><b>Answered in seconds</b><span>at 7pm, while you're busy</span></span></div>
</div>
<script>(function(){var box=document.getElementById('pmsgs');if(!box||matchMedia('(prefers-reduced-motion: reduce)').matches)return;var ms=[].slice.call(box.querySelectorAll('.m')),ty=box.querySelector('.typing'),i=0;
function step(){if(i>=ms.length){setTimeout(function(){ms.forEach(function(m){m.classList.remove('show')});i=0;step()},4500);return}var m=ms[i];
if(m.classList.contains('b')){ty.classList.add('show');box.insertBefore(ty,m);setTimeout(function(){ty.classList.remove('show');m.classList.add('show');i++;setTimeout(step,1700)},1100)}else{m.classList.add('show');i++;setTimeout(step,1300)}}
setTimeout(step,500)})()</script>`;

// Photos (Pexels, free licence) for the main business types; the rest stay as icon tiles.
const PHOTO_CARDS = [
  ['/takeaways', 'takeaway', 'Takeaways', 'Orders on WhatsApp, no commission'],
  ['/trades', 'trades', 'Trades', 'Enquiries, call-outs and photo quotes'],
  ['/salons', 'salon', 'Salons and barbers', 'Bookings from your real free times'],
  ['/for-cafes', 'cafe', 'Cafés and bakeries', 'Pre-orders and collection times'],
  ['/for-shops', 'shop', 'Independent shops', 'Stock, prices and delivery questions'],
];

const PLANS = [
  ['Free', '£0', 'Website chat only, set up by our AI from your website.', '/signup?plan=free', 'Start free'],
  ['Starter', '£29', 'Website and WhatsApp, 300 AI replies a month. No set-up fee.', '/pricing', 'See what\'s included'],
  ['Pro', '£79', '3,000 AI replies, order updates, basket reminders and campaigns.', '/pricing', 'See what\'s included'],
  ['Managed', '£249', 'Done for you: we set it up, keep it right and make changes monthly.', '/demo', 'Book a call', true],
];


function home() {
  const B = esc(brand());
  const who = MENU_WHO.flatMap(([, items]) => items);
  return layout('/', `
<section class="hero vid">${heroBg()}<div class="wrap">
<div>
<span class="kicker"><span class="dot"></span>AI assistant for WhatsApp and your website</span>
<h1>Your customers message at 11pm. Someone should answer.</h1>
<p class="lead">${B} puts an assistant on your website and your WhatsApp that knows your products, your prices, your opening hours and your delivery areas. It answers instantly, takes orders, and passes anything tricky to you.</p>
<form id="try" class="tryform" method="post" action="/try">
<label for="tryurl" class="tlabel">See <b>your own</b> assistant in 60 seconds. Type your website:</label>
<div class="trow"><input id="tryurl" name="website" required placeholder="yourshop.co.uk" autocomplete="url" inputmode="url"><input type="text" name="company_website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true"><button class="btn">Build my assistant ${icon('arrow')}</button></div>
<p class="mute" style="font-size:13px;margin:8px 0 0">Free, no sign-up. We read a few public pages of your site and you chat with the result.</p>
</form>
<p class="note" style="margin-top:18px">${config.signupEnabled ? '<a href="/signup?plan=free">Start free</a> (website chat, no card) · ' : ''}<a href="/demo">Or book a 20-minute demo</a>${siteChatTenant() ? ' · The chat button in the corner is the real thing, answering questions about ' + B + '.' : ''}</p>
</div>
${heroPhone()}
</div></section>

<div class="strip"><div class="wrap">
<div>${icon('clock')}Answers 24/7, in seconds</div>
<div>${icon('cart')}Orders and bookings on WhatsApp</div>
<div>${icon('pound')}No commission per order</div>
<div>${icon('shield')}Set up and checked for you</div>
</div></div>

<section class="alt"><div class="wrap">
<h2 class="center" style="max-width:760px">Sound familiar?</h2>
<p class="sub center">The questions don't stop when you close – or when you're busy serving the customer in front of you.</p>
<div class="grid3">
<div class="card lift reveal"><span class="ic">${icon('clock')}</span><h3>Half your enquiries come after hours</h3><p>Half your enquiries arrive when you're closed, and most people won't wait until morning.</p></div>
<div class="card lift reveal"><span class="ic">${icon('chat')}</span><h3>The same fifteen questions</h3><p>The same fifteen questions, every day. Do you deliver to my postcode. Is this in stock. What time do you close. How much is delivery.</p></div>
<div class="card lift reveal"><span class="ic">${icon('person')}</span><h3>Answered between jobs – or not at all</h3><p>You answer them on your phone, between serving people, or you don't answer them at all.</p></div>
</div></div></section>

<section id="features"><div class="wrap">
<div class="center" style="max-width:760px"><span class="kicker">What it actually does</span><h2 style="margin-top:14px">One assistant. Your website and your WhatsApp.</h2><p class="sub">It works from your own information, does the repetitive half of the job and hands the rest to you.</p></div>

<div class="row reveal" id="answers"><div class="txt"><span class="kicker">${icon('chat')} Answers</span><h2 style="margin-top:12px">Answers from your own website – not from guesswork</h2>
<p>It reads your pages, price list and policies, and re-reads them every week. If it doesn't know, it says so and fetches you rather than inventing an answer.</p>
<ul class="ticks"><li>Delivery areas, opening hours, stock, prices and policies</li><li>Replies in your customer's language</li><li>Re-reads your site every week, so new prices are picked up</li></ul></div>
<div class="mock photo" style="background-image:url(/site-media/shop.jpg)"><div class="win"><div class="tb"><i></i><i></i><i></i><span>yourshop.co.uk</span></div><div class="bd">
<div class="bub q">Can I return it if it doesn't fit?</div>
<div class="bub a">Yes – unused items can come back within 30 days for a full refund. Pop it in the post with the returns slip and we'll refund you when it arrives.<br><span class="src">${icon('check')} From your returns page</span></div>
<div class="bub q">And do you deliver on Saturdays?</div>
<div class="bub a">We do – order before 2pm on Friday for Saturday delivery.<br><span class="src">${icon('check')} From your delivery page</span></div>
</div></div></div></div>

<div class="row flip reveal" id="orders"><div class="txt"><span class="kicker">${icon('cart')} Orders</span><h2 style="margin-top:12px">Tap-to-order on WhatsApp, paid and confirmed</h2>
<p>Customers browse, build a basket and check out without leaving the chat. Delivery zones, time slots, card payment or cash on delivery – the way you already work.</p>
<ul class="ticks"><li>Connects to Shopify and WooCommerce, or we load your menu</li><li>Order updates, so you stop answering "where is it?"</li><li>No commission per order, unlike the delivery apps</li></ul></div>
<div class="mock photo" style="background-image:url(/site-media/pizza.jpg)"><div class="prods">
<div class="prod"><span class="th" style="background:#fff1e6">🍕</span><span><b>Margherita</b><span>Tomato, mozzarella, basil</span></span><span class="add done">✓ 2 added</span></div>
<div class="prod"><span class="th" style="background:#e7efff">🥗</span><span><b>Garden salad</b><span>£6.50</span></span><span class="add">Add</span></div>
<div class="prod"><span class="th" style="background:#fdeef3">🍰</span><span><b>Tiramisu</b><span>£5.00</span></span><span class="add">Add</span></div>
<div class="prod"><span class="th" style="background:#dcfae6">🛵</span><span><b>Delivery to SW1</b><span>About 35 min · £2.50</span></span><span class="add done">✓</span></div>
</div></div></div>

<div class="row reveal" id="bookings"><div class="txt"><span class="kicker">${icon('calendar')} Bookings and enquiries</span><h2 style="margin-top:12px">Takes the booking or the job details, one question at a time</h2>
<p>Customers pick from your real free times, or the assistant collects what you need for a quote – name, number, postcode, photos – and sends it to you ready to act on.</p>
<ul class="ticks"><li>Reminders the day before, and a "book again" nudge</li><li>Flags emergencies and anything urgent straight to you</li><li>Checks you cover their area before taking the job</li></ul></div>
<div class="mock photo" style="background-image:url(/site-media/salon.jpg)"><div class="slots"><h4>Cut &amp; finish with Amy</h4><div class="d">Saturday 13 December</div>
<div class="g"><span class="off">09:00</span><span>09:45</span><span class="on">10:30</span><span class="off">11:15</span><span>13:00</span><span>14:30</span></div>
<div class="ok">${icon('check')} Booked for 10:30 – reminder on Friday</div></div></div></div>

<div class="row flip reveal" id="inbox"><div class="txt"><span class="kicker">${icon('inbox')} You stay in charge</span><h2 style="margin-top:12px">Every conversation in one inbox. Step in any time.</h2>
<p>You see everything it says. The moment someone asks for a person, or it's out of its depth, it hands over – and when you reply yourself, the assistant steps back.</p>
<ul class="ticks"><li>Alerts by email and WhatsApp for new orders and hand-overs</li><li>Works from your phone</li><li>Turn it off any time, in one click</li></ul></div>
<div class="mock navy"><div class="inbox"><div class="h">Inbox<span>Today</span></div>
<div class="it"><span class="av" style="background:#0b5fff">SM</span><span><b>Sarah M.</b><p>2 × Margherita, cash on delivery</p></span><span class="tag ord">Order #1042</span></div>
<div class="it"><span class="av" style="background:#ff7a1a">JT</span><span><b>James T.</b><p>Can I talk to someone about a party?</p></span><span class="tag you">Needs you</span></div>
<div class="it"><span class="av" style="background:#067647">PK</span><span><b>Priya K.</b><p>Do you have gluten-free bases?</p></span><span class="tag ai">Answered</span></div>
<div class="it"><span class="av" style="background:#7a5af8">DL</span><span><b>Dan L.</b><p>Table for 4 on Friday at 7?</p></span><span class="tag ai">Booked</span></div>
</div></div></div>
</div></section>

<section class="alt"><div class="wrap">
<h2 class="center">And the jobs nobody has time for</h2>
<p class="sub center">Included on the paid plans – see <a href="/pricing">pricing</a> for which plan has what.</p>
<div class="grid">
<div class="card lift reveal"><span class="ic">${icon('cart')}</span><h3>Chases abandoned baskets</h3><p>On WhatsApp, which people actually read.</p></div>
<div class="card lift reveal"><span class="ic">${icon('truck')}</span><h3>Sends order updates</h3><p>So you stop answering "where is it".</p></div>
<div class="card lift reveal"><span class="ic">${icon('megaphone')}</span><h3>Runs campaigns</h3><p>To customers who have opted in, with the consent record kept properly for you.</p></div>
<div class="card lift reveal"><span class="ic">${icon('lang')}</span><h3>Speaks their language</h3><p>Customers can ask in their own language and get the answer in it.</p></div>
<div class="card lift reveal"><span class="ic">${icon('plug')}</span><h3>Works with your shop</h3><p>Shopify and WooCommerce, or a menu we load for you – even from a photo.</p></div>
<div class="card lift reveal"><span class="ic">${icon('person')}</span><h3>Hands over to you</h3><p>The moment someone asks for a person, or the moment it's out of its depth.</p></div>
</div></div></section>

<section><div class="wrap">
<h2 class="center">Built for businesses like yours</h2>
<p class="sub center">Pick yours to see what it does for your kind of business.</p>
<div class="pcards">${PHOTO_CARDS.map(([h, img, t, s]) => `<a class="pcard reveal" href="${h}"><img src="/site-media/${img}.jpg" alt="" loading="lazy" width="600" height="400"><span><b>${t}</b><em>${s}</em></span></a>`).join('')}</div>
<div class="tiles">${who.filter(([h]) => !PHOTO_CARDS.some(([p]) => p === h)).map(([h, ic, t, s]) => `<a class="tile reveal" href="${h}"><span class="ic">${icon(ic)}</span><span>${t}<em>${s}</em></span></a>`).join('')}</div>
</div></section>

<section class="alt" id="how-it-works"><div class="wrap">
<h2 class="center">How it works</h2>
<p class="sub center">Usually live on your website the same day. WhatsApp takes a few days longer while Meta checks your business.</p>
<ol class="steps">
<li class="reveal"><h3>We set it up</h3><p class="mute">You send us your website, your price list and your policies. We load them in, write your messages and test it. Usually a day, sometimes two.</p></li>
<li class="reveal"><h3>It goes on your site, and on WhatsApp</h3><p class="mute">One line of code on your website. WhatsApp takes longer because Meta has to verify your business. We do that part with you.</p></li>
<li class="reveal"><h3>You watch it work</h3><p class="mute">Every conversation lands in one inbox. You step in whenever you want, from your phone.</p></li>
</ol></div></section>

<section class="band"><div class="orb"></div><div class="wrap">
<div><span class="kicker" style="background:rgba(255,255,255,.1);color:#d6e4ff">The honest bit</span>
<p class="q" style="margin-top:16px">It won't replace your staff, and we won't pretend it does. It handles the repetitive half so the people half gets your attention.</p>
<p>If you're the one answering WhatsApp at 11pm, that's the half it takes off you.</p></div>
<div class="mock navy" style="min-height:0;padding:0;background:none"><div class="inbox"><div class="h">Tonight, while you were closed<span>23:00</span></div>
<div class="it"><span class="av" style="background:#067647">${icon('check')}</span><span><b>Answered</b><p>Opening hours, delivery areas, allergens</p></span></div>
<div class="it"><span class="av" style="background:#0b5fff">${icon('cart')}</span><span><b>Taken</b><p>Orders and bookings for tomorrow</p></span></div>
<div class="it"><span class="av" style="background:#ff7a1a">${icon('person')}</span><span><b>Saved for you</b><p>The ones that need a person, with their details</p></span></div>
</div></div>
</div></section>

<section><div class="wrap">
<h2 class="center">Simple monthly plans</h2>
<p class="sub center">Meta charges you directly for WhatsApp messages, at their rates – we don't mark that up. <a href="/whatsapp-cost-calculator">Work out yours</a>.</p>
<div class="plans">${PLANS.filter(([n]) => n !== 'Free' || config.signupEnabled).map(([n, amt, d, h, cta, best]) => `<div class="plan${best ? ' best' : ''} reveal">${best ? '<span class="flag">Done for you</span>' : ''}<h3>${n}</h3><div class="amt">${amt}<small>/month</small></div><p>${d}</p><a class="btn${best ? '' : ' alt'}" href="${h}">${cta}</a></div>`).join('')}</div>
<p class="center mute" style="margin-top:18px"><a href="/pricing">Compare every plan →</a></p>
</div></section>

<section class="alt"><div class="wrap" style="max-width:820px">
<h2 class="center">Questions owners ask us</h2>
${faqHtml(HOME_FAQ)}
<p class="center"><a href="/whatsapp-cost-calculator">Work out your WhatsApp bill →</a></p>
</div></section>

<section><div class="wrap"><div class="final reveal">
<h2>See it on your own business first</h2>
<p>Book 20 minutes. We'll load your website into it live on the call and you can ask it anything your customers would. If it isn't good enough, you'll know inside five minutes and we'll both have saved a fortnight.</p>
<p style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin:0"><a class="btn" href="/demo">Book a demo</a><a class="btn alt" href="/try">Try it free now</a></p>
${config.supportEmail ? `<p style="margin:18px auto 0;font-size:15px">Or email <a style="color:#fff" href="mailto:${esc(config.supportEmail)}">${esc(config.supportEmail)}</a></p>` : ''}
</div></div></section>
${REVEAL_JS}`, {
    extraHead: HOME_HEAD,
    ld: [faqLd(HOME_FAQ), { '@type': 'SoftwareApplication', name: brand(), applicationCategory: 'BusinessApplication', operatingSystem: 'Web', url: url('/'), offers: { '@type': 'AggregateOffer', priceCurrency: 'GBP', lowPrice: '29', highPrice: '249', offerCount: '3' } }],
  });
}


// ---------------- Pricing ----------------
const PRICING_FAQ = [
  ['Is there a free plan?', 'Yes, for website chat: 100 chats and 100 AI replies a month, set up by our AI from your website, with a small "Powered by" link. No card needed. WhatsApp needs a paid plan.'],
  ['Is there a free trial?', `Yes. Paid plans start with a ${config.trialDays}-day free trial, no card needed. You can also try your own assistant right now: type your website on the home page. WhatsApp itself goes live once Meta has checked your business, which usually takes a few days.`],
  ['How long is the contract?', 'Monthly, cancel whenever. There is no set-up fee on Starter and Pro. If you choose our done-for-you set-up, that one-off fee is non-refundable once the work is done.'],
  ['What if I go over my AI replies?', 'We tell you before you get there, and you move up a plan or we add a top-up. It never just stops answering your customers.'],
  ['Do you take a cut of my sales?', 'No. Flat fee, whatever you sell.'],
  ['Who owns the data?', "You do. Export it or have it deleted at any time. We're your data processor and we'll sign a DPA."],
];
function pricing() {
  const r = getRates().GB;
  const p = (x) => `${+(x * 100).toFixed(1)}p`;
  const rows = [
    ['Monthly', '£0', '£29', '£79', '£249'],
    ['Set-up', 'Do it yourself (AI sets it up)', 'Free (AI sets it up, we check it)', 'Free (AI sets it up, we check it)', 'From £500, done for you'],
    ['Website assistant', 'Yes', 'Yes', 'Yes', 'Yes'],
    ['WhatsApp', '—', 'Yes', 'Yes', 'Yes'],
    ['AI replies included', '100', '300', '3,000', '20,000'],
    ['Website pages learnt', '15', '20', '100', '500'],
    ['Order updates and cart recovery', '—', '—', 'Yes', 'Yes'],
    ['Campaigns with consent records', '—', '—', 'Yes', 'Yes'],
    ['Changes made for you', '—', '—', '—', 'Monthly'],
    ['"Powered by" link in the chat', 'Yes', '—', '—', '—'],
    ['Support', 'Email', 'Email', 'Email', 'Phone, same day'],
  ];
  return layout('/pricing', `
<section class="hero"><div class="wrap">
<h1>Two prices, and Meta's</h1>
<p class="lead">A monthly fee, and no set-up fee on Starter and Pro. Meta charges you separately for WhatsApp messages, directly, at their rates. We don't mark that up and we don't hide it. There's a calculator so you can see yours before you commit.</p>
</div></section>

<section><div class="wrap">
<h2>Set-up: free, or done for you from £500</h2>
<p><b>Starter and Pro: no set-up fee.</b> Type your website (or upload a photo of your menu): our AI reads it and sets your assistant up in minutes, and we check it before it goes live.</p>
<p><b>Done for you (from £500 – optional on Starter and Pro, standard on Managed):</b> we load your products, prices, policies and opening hours, write your message templates, take you through Meta's verification, and test it against real questions until it holds up. One day for a straightforward shop, two or three for something complicated.</p>
<p>Worth it if you'd rather not touch a dashboard at all. A bot loaded badly is worse than no bot, so we check every assistant before it goes live either way.</p>
<p>Just want the chat on your website? The <b>Free plan</b> is do-it-yourself: type your website, our AI reads it and sets the assistant up, and you paste one line onto your site.${config.signupEnabled ? ' <a href="/signup?plan=free">Start free</a>' : ''}</p>
</div></section>

<section><div class="wrap">
<h2>Monthly plans</h2>
<p class="mute">Most businesses we work with take Managed, because they'd rather we kept it right than learn the dashboard.</p>
<div class="tablewrap"><table>
<thead><tr><th></th><th>Free</th><th>Starter</th><th>Pro</th><th>Managed</th></tr></thead>
<tbody>${rows.map(([k, ...v], i) => `<tr><th scope="row">${esc(k)}</th>${v.map((x) => `<td>${i === 0 ? `<span class="price">${esc(x)}</span>` : esc(x)}</td>`).join('')}</tr>`).join('')}</tbody>
</table></div>
<p class="mute">Prices exclude VAT where it applies.</p>
<p><a class="btn" href="/try">Try your own assistant free</a> <a class="btn ghost" href="/demo">Book a demo</a>${config.signupEnabled ? ' <a class="btn ghost" href="/signup?plan=free">Start free</a>' : ''}</p>
<p class="mute" style="font-size:14px">✓ ${config.trialDays}-day free trial on paid plans &nbsp;·&nbsp; ✓ No card needed to start &nbsp;·&nbsp; ✓ Monthly, cancel any time &nbsp;·&nbsp; ✓ No set-up fee on Starter and Pro &nbsp;·&nbsp; ✓ No cut of your sales</p>
</div></section>

<section id="meta-fees"><div class="wrap">
<h2>What WhatsApp costs on top</h2>
<p>Meta bills you directly for WhatsApp messages. You add a card to your own Meta account and they charge it. We never touch that money.</p>
<p>Since October 2026 the rough shape in the UK is:</p>
<ul class="plain">
<li><b>Replies to customers who messaged you first:</b> your first ${FREE_SERVICE_PER_MONTH.toLocaleString('en-GB')} a month are free, then about ${p(r.service)} each.</li>
<li><b>Order updates and confirmations:</b> about ${p(r.utility)} each.</li>
<li><b>Marketing messages:</b> about ${p(r.marketing)} each.</li>
</ul>
<p>A shop having thirty conversations a week typically pays Meta nothing at all. A busy one running campaigns might pay £20 to £40. Rates are set by where your customer is, not where you are, and Meta changes them from time to time.</p>
<p><a class="btn ghost" href="/whatsapp-cost-calculator">Work out your Meta bill</a></p>
</div></section>

<section><div class="wrap"><h2>Pricing questions</h2>${faqHtml(PRICING_FAQ)}</div></section>`, {
    ld: [faqLd(PRICING_FAQ), { '@type': 'Product', name: `${brand()} monthly plans`, brand: { '@type': 'Brand', name: brand() }, offers: [['Free', 0], ['Starter', 29], ['Pro', 79], ['Managed', 249]].map(([n, v]) => ({ '@type': 'Offer', name: n, price: String(v), priceCurrency: 'GBP', url: url('/pricing') })) }],
  });
}

// ---------------- Takeaways ----------------
const TAKEAWAY_FAQ = [
  ["I'm too busy to learn software.", "You don't need to. We set it up and you use WhatsApp exactly as you do now."],
  ['My menu changes.', 'Send us the new one and it updates, or change it yourself in two minutes.'],
  ['Customers want to speak to a person.', "Anyone who asks gets you. It's answering the ones who just want to know if you're open."],
  ['What about allergies?', 'It gives your allergen information and tells anyone with an allergy question to speak to you directly. It never guesses about food safety.'],
];
function takeaways() {
  const B = esc(brand());
  return layout('/takeaways', `
<section class="hero"><div class="wrap">
<h1>Take orders on WhatsApp. Keep the whole order value.</h1>
<p class="lead">Your customers already message you. ${B} answers them, shows the menu, takes the order and sends it to you, without the 14 to 30 per cent the delivery apps take off the top.</p>
<p><a class="btn" href="/demo">Book a 20-minute demo</a></p>
</div></section>

<section><div class="wrap">
<h2>Sound familiar?</h2>
<ul class="plain">
<li>The phone rings during the Friday rush and nobody can get to it.</li>
<li>Orders come in on WhatsApp, get written down on a pad, and one gets missed.</li>
<li>Someone asks if you deliver to their postcode for the fortieth time this week.</li>
<li>The apps bring orders but take a third of each one, and you never learn who the customer was.</li>
</ul></div></section>

<section><div class="wrap">
<h2>What changes</h2>
<ul class="ticks">
<li>Customers message your WhatsApp number and get an answer in seconds, at any hour.</li>
<li>The menu appears in the chat. They pick, it builds the order, it confirms the total.</li>
<li>It checks their postcode against your delivery area before taking the order, so you stop refunding people you can't reach.</li>
<li>It knows your opening hours, so at 2am it takes the order for tomorrow or says you're closed, rather than leaving someone waiting.</li>
<li>The order lands in one place with the address and the phone number: yours to keep, not the app's.</li>
</ul></div></section>

<section><div class="wrap"><div class="callout">
<h2>The money bit</h2>
<p>A £25 order through a delivery app costs you around £5 in commission. Twenty of those a week is roughly £400 a month, every month. Our Pro plan is £79.</p>
<p>We're not going to replace the apps. They bring you customers you'd never reach. But the customers who already know you and already message you shouldn't be costing you a third of the order.</p>
</div></div></section>

<section><div class="wrap"><h2>Takeaway owners ask</h2>${faqHtml(TAKEAWAY_FAQ)}</div></section>

<section><div class="wrap">
<h2>We'll load your menu on the call</h2>
<p class="lead">Twenty minutes, your actual menu, your actual postcodes. Ask it what your customers ask you.</p>
<p><a class="btn" href="/demo">Book a demo</a>${config.contactPhone ? ` <span class="mute">· <a href="tel:${esc(config.contactPhone.replace(/[^\d+]/g, ''))}">${esc(config.contactPhone)}</a></span>` : ''}</p>
</div></section>`, { ld: [faqLd(TAKEAWAY_FAQ), { '@type': 'Service', name: 'WhatsApp ordering for takeaways', provider: { '@type': 'Organization', name: brand() }, areaServed: 'GB', serviceType: 'WhatsApp ordering and customer messaging' }] });
}

// ---------------- Cost calculator ----------------
export const COUNTRIES = [['GB', 'United Kingdom'], ['IE', 'Ireland'], ['DEFAULT', 'Somewhere else (rough average)']];
const num = (v, d, max = 1e6) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : d; };
export function calcInputs(q = {}) {
  return { customers: num(q.c, 200), replies: num(q.r, 7, 200), updates: num(q.u, 200), marketing: num(q.m, 80), country: COUNTRIES.some(([k]) => k === q.cc) ? q.cc : 'GB' };
}
export function calculate(i) {
  const r = getRates()[i.country] || getRates().DEFAULT;
  const replies = i.customers * i.replies;
  const paidReplies = Math.max(0, replies - FREE_SERVICE_PER_MONTH);
  const lines = [
    { key: 'replies', label: 'Replies in conversation', count: replies, rate: r.service, free: FREE_SERVICE_PER_MONTH, cost: paidReplies * r.service },
    { key: 'updates', label: 'Order updates', count: i.updates, rate: r.utility, cost: i.updates * r.utility },
    { key: 'marketing', label: 'Marketing', count: i.marketing, rate: r.marketing, cost: i.marketing * r.marketing },
  ];
  const total = lines.reduce((s, l) => s + l.cost, 0);
  return { lines, total: Math.round(total * 100) / 100 };
}
const CALC_FACTS = [
  ['Does WhatsApp pricing depend on where my customer is?', 'Yes. The rate depends on where your customer is, not where you are.'],
  ['How many WhatsApp replies are free each month?', `Your first ${FREE_SERVICE_PER_MONTH.toLocaleString('en-GB')} replies each month are free, per phone number.`],
  ['How much do WhatsApp marketing messages cost?', 'Marketing messages cost about three times a normal reply, and Meta decides which category a message falls into, not you.'],
];
const money = (n) => `£${n.toFixed(2)}`;
const pence = (x) => `${+(x * 100).toFixed(1)}p`;
function resultHtml(i, res) {
  const rounded = res.total < 1 ? 'Nothing, most months' : `About £${Math.round(res.total)} a month`;
  return `<p class="mute" style="margin:0">Your estimated Meta bill</p><p class="big" id="calc-total">${esc(rounded)}</p>
<div class="tablewrap" style="margin-top:14px"><table><thead><tr><th>Messages</th><th>Count</th><th>Rate</th><th>Cost</th></tr></thead><tbody>
${res.lines.map((l) => `<tr><td>${esc(l.label)}</td><td>${l.count.toLocaleString('en-GB')}</td><td>${l.free ? `first ${l.free.toLocaleString('en-GB')} free, then ${pence(l.rate)}` : pence(l.rate)}</td><td>${money(l.cost)}</td></tr>`).join('')}
<tr><th scope="row">Total</th><td></td><td></td><th>${money(res.total)}</th></tr></tbody></table></div>`;
}
function calculator(q) {
  const i = calcInputs(q);
  const res = calculate(i);
  const share = `/whatsapp-cost-calculator?c=${i.customers}&r=${i.replies}&u=${i.updates}&m=${i.marketing}&cc=${i.country}`;
  const rates = getRates();
  const field = (name, label, value, help) => `<label for="f-${name}">${label}</label><input id="f-${name}" name="${name}" type="number" min="0" inputmode="numeric" value="${value}">${help ? `<div class="mute" style="font-size:14px">${help}</div>` : ''}`;
  return layout('/whatsapp-cost-calculator', `
<section class="hero"><div class="wrap">
<h1>What will WhatsApp actually cost you?</h1>
<p class="lead">Meta changed how it charges in October 2026 and most comparison articles are still wrong about it. Put your numbers in and get a monthly figure at current UK rates.</p>
<p class="mute">No email needed. The result is right here.</p>
</div></section>

<section style="border-top:0;padding-top:0"><div class="wrap grid" style="align-items:start">
<form class="card" id="calc" method="get" action="/whatsapp-cost-calculator">
${field('c', 'How many customers message you in a month?', i.customers)}
${field('r', 'Roughly how many replies does a typical conversation take?', i.replies)}
${field('u', 'How many order updates or confirmations do you send a month?', i.updates)}
${field('m', 'How many marketing messages a month, if any?', i.marketing, 'Put 0 if you don\'t send offers.')}
<label for="f-cc">Where are most of your customers?</label><select id="f-cc" name="cc">${COUNTRIES.map(([k, n]) => `<option value="${k}"${k === i.country ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
<div class="mute" style="font-size:14px">This is the one most people get wrong: Meta charges by your customer's country.</div>
<p><button class="btn" type="submit">Work it out</button></p>
</form>
<div class="card" aria-live="polite"><div id="calc-result">${resultHtml(i, res)}</div>
<p style="margin-top:14px"><a id="calc-share" href="${esc(share)}">Link to this result</a> <span class="mute">(send it to your business partner)</span></p></div>
</div></section>

<section><div class="wrap">
<h2>Three things worth knowing</h2>
<ul class="plain">${CALC_FACTS.map(([, a]) => `<li>${esc(a)}</li>`).join('')}</ul>
<p class="mute">Rates checked against Meta's published rate card on ${esc(RATES_CHECKED_ON)}. Meta changes them periodically.</p>
</div></section>

<section><div class="wrap">
<p>That's Meta's bill. Ours is £29 to £249 a month depending on what you need, plus set-up. <a href="/pricing">See pricing</a> · <a href="/demo">Book a demo</a></p>
<p>Already on a WhatsApp platform? <a href="/whatsapp-fee-checker">Check how much it adds on top of Meta's fees</a>.</p>
<form class="card" id="calc-email" style="max-width:560px" method="post" action="/calculator-email">
<h3>Email me this breakdown</h3><p>Optional. We'll send the numbers to you, and nothing else unless you ask.</p>
<input type="hidden" name="c" value="${i.customers}"><input type="hidden" name="r" value="${i.replies}"><input type="hidden" name="u" value="${i.updates}"><input type="hidden" name="m" value="${i.marketing}"><input type="hidden" name="cc" value="${esc(i.country)}">
<label for="ce-email">Your email</label><input id="ce-email" name="email" type="email" required autocomplete="email">
<div class="hp" aria-hidden="true"><label>Leave empty<input name="company_website" tabindex="-1" autocomplete="off"></label></div>
<p><button class="btn ghost" type="submit">Email it to me</button></p><p id="ce-res" class="mute"></p>
</form>
</div></section>
<script>
(() => {
  const RATES = ${JSON.stringify(rates)}, FREE = ${FREE_SERVICE_PER_MONTH};
  const f = document.getElementById('calc');
  const n = (v, max = 1e6) => { v = Math.floor(Number(v)); return Number.isFinite(v) && v >= 0 ? Math.min(v, max) : 0; };
  const p = (x) => +(x * 100).toFixed(1) + 'p', m = (x) => '£' + x.toFixed(2), fmt = (x) => x.toLocaleString('en-GB');
  const run = () => {
    const i = { c: n(f.c.value), r: n(f.r.value, 200), u: n(f.u.value), m: n(f.m.value), cc: f.cc.value };
    const r = RATES[i.cc] || RATES.DEFAULT, replies = i.c * i.r;
    const lines = [['Replies in conversation', replies, 'first ' + fmt(FREE) + ' free, then ' + p(r.service), Math.max(0, replies - FREE) * r.service], ['Order updates', i.u, p(r.utility), i.u * r.utility], ['Marketing', i.m, p(r.marketing), i.m * r.marketing]];
    const total = lines.reduce((s, l) => s + l[3], 0);
    document.getElementById('calc-result').innerHTML = '<p class="mute" style="margin:0">Your estimated Meta bill</p><p class="big">' + (total < 1 ? 'Nothing, most months' : 'About £' + Math.round(total) + ' a month') + '</p><div class="tablewrap" style="margin-top:14px"><table><thead><tr><th>Messages</th><th>Count</th><th>Rate</th><th>Cost</th></tr></thead><tbody>' + lines.map((l) => '<tr><td>' + l[0] + '</td><td>' + fmt(l[1]) + '</td><td>' + l[2] + '</td><td>' + m(l[3]) + '</td></tr>').join('') + '<tr><th scope="row">Total</th><td></td><td></td><th>' + m(total) + '</th></tr></tbody></table></div>';
    const qs = 'c=' + i.c + '&r=' + i.r + '&u=' + i.u + '&m=' + i.m + '&cc=' + encodeURIComponent(i.cc);
    document.getElementById('calc-share').href = '/whatsapp-cost-calculator?' + qs;
    history.replaceState(null, '', '?' + qs);
    const e = document.getElementById('calc-email'); ['c', 'r', 'u', 'm', 'cc'].forEach((k) => (e[k].value = i[k]));
  };
  f.addEventListener('input', run); f.addEventListener('submit', (ev) => { ev.preventDefault(); run(); });
  const e = document.getElementById('calc-email');
  e.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const out = document.getElementById('ce-res'); out.textContent = 'Sending…';
    const body = Object.fromEntries(new FormData(e));
    const res = await fetch('/calculator-email', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false }));
    out.textContent = res.ok ? 'Sent. Check your inbox.' : (res.error || 'Sorry, that didn\\'t work. Please try again.');
  });
})();
</script>`, {
    ld: [faqLd(CALC_FACTS), { '@type': 'WebApplication', name: 'WhatsApp Business API cost calculator (UK)', url: url('/whatsapp-cost-calculator'), applicationCategory: 'BusinessApplication', operatingSystem: 'Web', offers: { '@type': 'Offer', price: '0', priceCurrency: 'GBP' } }],
  });
}

// ---------------- Comparison pages ----------------
function comparePage(c) {
  const B = esc(brand());
  const src = `<a href="${esc(c.pricingUrl)}" rel="nofollow noopener" target="_blank">${esc(c.name)}'s pricing page</a>`;
  const faq = [...c.faq, [`Where do these ${c.name} facts come from?`, `From ${c.name}'s own website, read on ${CHECKED_ON}. Prices and plans change, so check their pricing page before you decide.`]];
  return layout(`/${c.slug}`, `
<section class="hero"><div class="wrap">
<p class="pill">${esc(c.name)} alternative</p>
<h1>${esc(c.name)} or ${B}? An honest comparison</h1>
<p class="lead">${esc(c.intro)}</p>
<p><a class="btn" href="/demo">Book a 20-minute demo</a></p>
</div></section>

<section><div class="wrap grid" style="align-items:start">
<div class="card"><h2>Where ${esc(c.name)} is better</h2><ul class="plain">${c.better.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
<div class="card"><h2>Where ${B} is different</h2><ul class="ticks">${c.different.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
</div></section>

<section><div class="wrap">
<h2>Side by side</h2>
<div class="tablewrap"><table>
<thead><tr><th></th><th>${esc(c.name)}</th><th>${B}</th></tr></thead>
<tbody>${c.rows.map(([k, them, us]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(them)}</td><td>${esc(us)}</td></tr>`).join('')}</tbody>
</table></div>
<p class="mute" style="font-size:15px">${esc(c.name)} details from ${src}, checked on ${esc(CHECKED_ON)}. Prices change; check theirs before you decide. Our prices are on our <a href="/pricing">pricing page</a>, and you can estimate Meta's fees with the <a href="/whatsapp-cost-calculator">cost calculator</a>.</p>
</div></section>

<section><div class="wrap grid">
<div class="card"><h2>Pick ${esc(c.name)} if…</h2><p>${esc(c.pickThem)}</p></div>
<div class="card"><h2>Pick ${B} if…</h2><p>${esc(c.pickUs)}</p></div>
</div></section>

<section><div class="wrap"><h2>Questions</h2>${faqHtml(faq)}</div></section>

<section><div class="wrap">
<h2>See it on your own business first</h2>
<p class="lead">Twenty minutes. We load your website in live on the call, and you ask it what your customers ask you. Then compare it with ${esc(c.name)} for yourself.</p>
<p><a class="btn" href="/demo">Book a demo</a></p>
<p class="mute" style="font-size:14px">${esc(c.name)} is a trademark of its owner. This page is our own comparison and is not endorsed by ${esc(c.name)}.</p>
</div></section>`, { ld: [faqLd(faq), { '@type': 'WebPage', name: c.title(brand()), url: url(`/${c.slug}`), dateModified: BUILT, about: [{ '@type': 'SoftwareApplication', name: c.name, url: c.pricingUrl.replace(/\/pricing$/, '') }, { '@type': 'SoftwareApplication', name: brand(), url: url('/') }] }] });
}

// ---------------- Trades and salons (R7: only what the product really does; no invented numbers or testimonials) ----------------
const TRADES_FAQ = [
  ['Will it give prices without seeing the job?', "Only prices you've written down (a call-out fee, an hourly rate, a fixed-price job). Otherwise it says an engineer will confirm, and takes the details so you can quote."],
  ['What happens with an emergency?', 'It asks how urgent the job is, and an urgent call-back is flagged 🚨 in your email and WhatsApp alert and at the top of your Today list. For gas, it tells the customer to call the National Gas Emergency number straight away.'],
  ['What if someone is outside my area?', "List the postcodes or towns you cover. If a customer is outside them, the assistant tells them kindly that it may be outside your usual area, and you still get the lead to decide."],
  ['Can customers send photos?', 'Yes, in the website chat and on WhatsApp. Photos are attached to their quote request, so you see the job before you price it. You approve every quote before it is sent.'],
  ['Do I need WhatsApp Business API?', "Not to start: the website chat works on its own. WhatsApp can be added later; Meta bills its own message fees to you directly, and the cost calculator shows what to expect."],
]
const SALON_FAQ = [
  ['Does it replace my booking system?', "It can take bookings itself, from the start times and services you set, or send people to your existing booking page. Bookings stay off until you switch them on, so it never offers times you don't have."],
  ['Can clients choose their stylist?', 'Yes. List your staff, which days they work and which services they do. When two or more people do a service, the chat asks who they would like, and only shows that person\'s free times.'],
  ['Will it double-book a long colour?', "No. Each booking blocks its own service's length (a two-hour colour blocks two hours), plus any gap you set between appointments."],
  ['What about patch tests?', "If your price list or policies say a patch test is needed, it mentions it when someone books that service. It never says whether a treatment is safe for someone: it says the therapist will check."],
  ['Does it send reminders?', "Yes: a reminder before the appointment (and a second one if you want), and an optional \"book again\" message a set number of days later. Messages respect quiet hours and a daily limit per client."],
]

function trades() {
  const B = esc(brand());
  return layout('/trades', `
<section class="hero"><div class="wrap">
<h1>Every enquiry answered, even when you're on a job.</h1>
<p class="lead">${B} answers customers on your website and WhatsApp from your own website's information, takes the job details one question at a time, and sends you a tidy lead – urgent ones flagged.</p>
<p><a class="btn" href="/examples#emergency">See it handle an emergency call-out</a> <a class="btn ghost" href="/try">Try it on your website</a></p>
</div></section>

<section><div class="wrap">
<h2>Sound familiar?</h2>
<ul class="plain">
<li>You're under a sink when the phone rings, and by the time you call back they've found someone else.</li>
<li>"How much for…?" messages that need a visit before you can say.</li>
<li>Enquiries from miles outside the area you cover.</li>
<li>Quotes sent and never heard of again.</li>
</ul></div></section>

<section><div class="wrap">
<h2>What it does</h2>
<ul class="ticks">
<li>Asks what the job is, the postcode and how soon – one short question at a time, with a Skip – so you get the details you'd have asked for.</li>
<li>Checks the postcode against the areas you cover and says so honestly when it's outside them.</li>
<li>Flags urgent jobs 🚨 in your email and WhatsApp alert, and reminds you if a lead is still waiting after 30 minutes.</li>
<li>Takes photos and attaches them to a quote request; you price and approve it, the customer gets a quote page to accept, and one friendly reminder two days later if they haven't.</li>
<li>Never gives a firm price without a visit unless you've listed one; gas and electrical safety advice is built in.</li>
<li>A simple board of your leads (new, contacted, won, lost) with the job values you enter.</li>
</ul>
<p><a href="/examples">See six real situations played through the assistant</a></p></div></section>

<section><div class="wrap"><h2>Trades ask</h2>${faqHtml(TRADES_FAQ)}</div></section>

<section><div class="wrap">
<h2>See it on your own business</h2>
<p class="lead">Put your website address in and it reads your pages in about a minute. Then ask it what your customers ask you.</p>
<p><a class="btn" href="/try">Try it on your website</a> <a class="btn ghost" href="/pricing">See pricing</a></p>
</div></section>`, { ld: [faqLd(TRADES_FAQ), { '@type': 'Service', name: 'AI receptionist for trades businesses', provider: { '@type': 'Organization', name: brand() }, areaServed: 'GB', serviceType: 'Website and WhatsApp enquiry handling' }] });
}

// ---------------- More trade pages (one template; only features the product really has) ----------------
export const VERTICALS = {
  cafes: {
    name: 'cafés and bakeries', title: 'WhatsApp ordering for cafés and bakeries',
    h1: 'Pre-orders and "what time do you close?" – answered while you bake.',
    lead: 'Customers order ahead on WhatsApp or your website, pick a collection time and pay by card or on collection. You get the order, not the questions.',
    pains: ['Phone ringing during the morning rush.', 'Christmas and cake orders written on scraps of paper.', '"Do you have vegan options?" messages at 10pm.', 'Paying an app 14–30% on orders from your own regulars.'],
    does: ['Order ahead for collection, with time slots and your opening hours – and days off when you text "closed monday".', 'Takes a photo of your menu and turns it into an order list you check.', 'Stamp card in the chat ("7/10 – 3 more for a free coffee") and one-tap "your usual?" for regulars.', 'Table cards with QR codes: customers order from the table, the order says which table.', 'Busy? Text "busy 20" and customers are told the wait before they order.'],
    faq: [['Do I need a website?', 'No. You get a free order page and a print kit with posters and table cards.'], ['Can customers pay on collection?', 'Yes – or by card through Stripe, with the confirmation back in the same chat.']],
  },
  florists: {
    name: 'florists', title: 'WhatsApp ordering for florists',
    h1: 'Bouquet orders with the card message, the date and the address – first time.',
    lead: 'Customers choose a bouquet, a delivery day and write the card message in WhatsApp or on your site. It asks what you would have asked, and you get a tidy order.',
    pains: ['Missing card messages and wrong delivery addresses.', 'Valentine\'s and Mother\'s Day enquiries piling up.', '"Do you deliver to…?" for every postcode.', 'Photos of "something like this" with no budget.'],
    does: ['Checkout questions you choose: card message, recipient, delivery instructions.', 'Delivery areas by postcode with their own fees and minimums, and delivery days and time slots.', 'A photo of a bouquet becomes a search of your own range.', 'Days off and seasonal busy periods: text "busy" or "closed 24/12-26/12".', 'Order updates in the chat: being made, out for delivery, delivered.'],
    faq: [['Can it take payment?', 'Yes, by card with Stripe, through your Shopify or WooCommerce checkout, or bank transfer.'], ['Will it promise a delivery time I can\'t do?', 'No. It only offers the days and times you set, and never invents a price.']],
  },
  garages: {
    name: 'garages and MOT centres', title: 'AI assistant for garages and MOT centres',
    h1: 'MOT and service enquiries booked in – not lost while you\'re under a car.',
    lead: 'It answers prices you list, takes the reg, the job and a preferred day, and books the slot or sends you a tidy lead. Missed calls get a WhatsApp reply.',
    pains: ['Phone ringing while your hands are dirty.', '"How much for a service on a 2015 Golf?" with no reg.', 'MOT reminders done by hand.', 'Customers who never call back after a quote.'],
    does: ['Bookings in the chat with your real times, a deposit if you want one, and reminders.', 'Asks for the reg, mileage and the problem, one question at a time.', 'Photo quotes: customers send a photo, you price it, they accept on a quote page.', 'Missed call → a WhatsApp message to people who have messaged you before, or a call-back task.', 'Only gives prices you have listed – everything else goes to you.'],
    faq: [['Can it check the MOT history?', 'Not yet – it asks for the reg and passes it to you.'], ['What about urgent breakdowns?', 'They\'re flagged 🚨 in your alert so you see them first.']],
  },
  cleaners: {
    name: 'cleaning companies', title: 'AI assistant for cleaning companies',
    h1: 'Quotes asked for at 9pm, answered at 9pm.',
    lead: 'It asks the size of the property, how often and the postcode, checks you cover the area, and sends you the lead – or books a slot.',
    pains: ['"How much for a 3-bed end of tenancy?" with no details.', 'Enquiries from outside the areas you cover.', 'Leads that go cold while you\'re on a job.'],
    does: ['Qualifying questions you choose (bedrooms, how often, pets, access).', 'Postcode check against your areas, honestly saying when it\'s outside.', 'Quote pages customers accept with one tap, and one friendly reminder.', 'A board of your leads: new, contacted, won, lost.'],
    faq: [['Will it give prices?', 'Only the ones on your website or price list. Anything else goes to you to quote.']],
  },
  shops: {
    name: 'independent shops', title: 'WhatsApp ordering for independent shops',
    h1: 'Your shop on WhatsApp – with the basket, the payment and the "is it in stock?"',
    lead: 'It answers from your Shopify or WooCommerce store or a built-in catalogue, puts items in the basket, takes payment and tells you. No cut of your sales.',
    pains: ['"Have you got this in a medium?" messages all evening.', 'Abandoned baskets you never hear about.', 'Customers who\'d buy again if someone asked.'],
    does: ['Live products, prices and stock from Shopify or WooCommerce – or a catalogue from a photo of your price list.', 'Basket, delivery or collection, payment link and the confirmation in the same chat.', 'Basket reminders and win-back messages to customers who said yes to offers.', '"Customers often add…" suggestions from what your customers really buy together.', 'Share links for every product for Instagram and Facebook.'],
    faq: [['Does it take a commission?', 'No. Flat monthly price; card fees are Stripe\'s or your own store\'s.']],
  },
  clinics: {
    name: 'clinics and therapists', title: 'AI assistant for clinics, physios and therapists',
    h1: 'New patient enquiries answered – and booked – out of hours.',
    lead: 'It answers questions from your own website, offers your real appointment times, takes a deposit if you want, and sends reminders. Anything clinical goes to you.',
    pains: ['Enquiries while you\'re with a patient.', 'No-shows.', '"Do you treat…?" questions you\'ve answered a hundred times.'],
    does: ['Bookings with your real times, staff and services, deposits and reminders.', 'Never gives medical advice: anything clinical is passed to you.', 'Answers from your own pages only – fees, opening times, parking, what to bring.', 'A short "how was it?" and a Google review request after the visit.'],
    faq: [['Is patient data safe?', 'Data is kept in the UK on our server, you can export or delete it, and we sign a data processing agreement.']],
  },
};

function vertical(key) {
  const v = VERTICALS[key];
  const B = esc(brand());
  return layout(`/for-${key}`, `
<section class="hero"><div class="wrap">
<h1>${esc(v.h1)}</h1>
<p class="lead">${B} ${esc(v.lead.replace(/^It /, 'It '))}</p>
<p><a class="btn" href="/try">Try it on your website – free</a> <a class="btn ghost" href="/pricing">See pricing</a></p>
<p class="mute" style="font-size:13px">No card needed · ${config.trialDays}-day free trial on paid plans · No set-up fee on Starter and Pro</p>
</div></section>
<section><div class="wrap"><h2>Sound familiar?</h2><ul class="plain">${v.pains.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div></section>
<section><div class="wrap"><h2>What it does for ${esc(v.name)}</h2><ul class="ticks">${v.does.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>
<p><a href="/commission-calculator">See what delivery apps cost you</a> · <a href="/examples">Watch it handle real situations</a></p></div></section>
<section><div class="wrap"><h2>Questions ${esc(v.name)} ask</h2>${faqHtml(v.faq)}</div></section>
<section><div class="wrap"><h2>See it on your own business</h2><p class="lead">Put your website address in and it reads your pages in about a minute. No website? Paste a few lines or a photo of your menu or price list.</p>
<p><a class="btn" href="/try">Try it free</a></p></div></section>`, { title: `${v.title} | ${brand()}`, description: v.lead.slice(0, 155), ld: [faqLd(v.faq)] });
}

function salons() {
  const B = esc(brand());
  return layout('/salons', `
<section class="hero"><div class="wrap">
<h1>Bookings in the chat, while you're with a client.</h1>
<p class="lead">${B} answers price-list questions exactly as you list them and books clients from your real free times – with the stylist they want – on your website and WhatsApp.</p>
<p><a class="btn" href="/examples#salon_booking">See a colour booking</a> <a class="btn ghost" href="/try">Try it on your website</a></p>
</div></section>

<section><div class="wrap">
<h2>Sound familiar?</h2>
<ul class="plain">
<li>Your phone buzzes mid-cut and you can't answer it.</li>
<li>"Have you got anything Saturday?" messages at 11pm.</li>
<li>A long colour booked into a slot that was only an hour.</li>
<li>Clients who forget, and clients who don't come back.</li>
</ul></div></section>

<section><div class="wrap">
<h2>What it does</h2>
<ul class="ticks">
<li>Books from the services, start times and staff you set: clients can choose who, and only see that person's free times.</li>
<li>Knows how long each service takes, so a two-hour colour blocks two hours, with any gap you want between clients.</li>
<li>Sends a reminder before the appointment (and a second if you like), and an optional "book again" message weeks later.</li>
<li>Answers prices exactly as listed, including "from" prices; mentions patch tests when your information says they're needed.</li>
<li>Bookings wait for you to confirm (or confirm automatically, if you prefer), with a day view per stylist.</li>
<li>After a visit, it can ask happy clients for a Google review.</li>
</ul>
<p><a href="/examples">See real situations played through the assistant</a></p></div></section>

<section><div class="wrap"><h2>Salon owners ask</h2>${faqHtml(SALON_FAQ)}</div></section>

<section><div class="wrap">
<h2>See it on your own salon</h2>
<p class="lead">Put your website address in and it reads your price list and pages in about a minute.</p>
<p><a class="btn" href="/try">Try it on your website</a> <a class="btn ghost" href="/pricing">See pricing</a></p>
</div></section>`, { ld: [faqLd(SALON_FAQ), { '@type': 'Service', name: 'Chat bookings for salons and barbers', provider: { '@type': 'Organization', name: brand() }, areaServed: 'GB', serviceType: 'Website and WhatsApp booking assistant' }] });
}

// ---------------- Demo ----------------
function demo({ sent = false, error = '' } = {}) {
  const B = esc(brand());
  return layout('/demo', `
<section class="hero"><div class="wrap" style="max-width:720px">
<h1>See it on your own business</h1>
<p class="lead">Twenty minutes. We load your website into ${B} live on the call, and you ask it anything your customers would. If it isn't good enough, you'll know inside five minutes.</p>
<p class="mute">Not ready for a call? <a href="/examples">Watch it handle six real situations</a> (an emergency, a photo quote, a booking…) or <a href="/try">try it on your own website</a>.</p>
${config.demoUrl ? `<p><a class="btn" href="${esc(config.demoUrl)}" rel="noopener">Pick a time in our calendar</a> <span class="mute">or send us your details below and we'll get back to you.</span></p>` : ''}
${sent ? `<div class="callout"><h2>Thanks, we've got it</h2><p>We'll be in touch within one working day to find a time.${contactLine() ? ` If it's urgent: ${contactLine()}.` : ''}</p></div>` : `
<form class="card" method="post" action="/demo">
${error ? `<p style="color:var(--warn)">${esc(error)}</p>` : ''}
<label for="d-name">Your name</label><input id="d-name" name="name" required autocomplete="name">
<label for="d-business">Business name</label><input id="d-business" name="business" required autocomplete="organization">
<label for="d-email">Email</label><input id="d-email" name="email" type="email" required autocomplete="email">
<label for="d-phone">Phone (optional)</label><input id="d-phone" name="phone" type="tel" autocomplete="tel">
<label for="d-website">Your website (optional)</label><input id="d-website" name="website" placeholder="yourshop.co.uk" autocomplete="url">
<label for="d-message">Anything we should know? (optional)</label><textarea id="d-message" name="message" rows="3" placeholder="What do customers ask you most?"></textarea>
<div class="hp" aria-hidden="true"><label>Leave empty<input name="company_website" tabindex="-1" autocomplete="off"></label></div>
<p><button class="btn" type="submit">Request a demo</button></p>
<p class="mute" style="font-size:14px">We only use these details to arrange your demo. See our <a href="/legal/privacy">privacy policy</a>.</p>
</form>`}
${contactLine() ? `<p class="mute">Prefer to talk? ${contactLine()}</p>` : ''}
</div></section>`, { noindex: sent });
}

const clean = (v, n = 200) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
const isEmail = (s) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s);
function saveLead(kind, b, data = {}) {
  return getDb().prepare('INSERT INTO leads (kind, name, business, email, phone, website, message, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(kind, clean(b.name, 120), clean(b.business, 120), clean(b.email, 200), clean(b.phone, 40), clean(b.website, 200), String(b.message ?? '').trim().slice(0, 2000), JSON.stringify(data)).lastInsertRowid;
}

export function sitemapXml() {
  // with MARKETING_REDIRECTS on, the pages that now live on the marketing site are left out (legal pages stay)
  const paths = [...PAGES.map((p) => p.path).filter((p) => !(redirectsOn() && redirectTarget(p))), '/legal/privacy', '/legal/terms', '/legal/dpa'];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map((p) => `  <url><loc>${esc(url(p))}</loc><lastmod>${BUILT}</lastmod><changefreq>${p === '/whatsapp-cost-calculator' ? 'monthly' : p.startsWith('/legal') ? 'yearly' : 'monthly'}</changefreq><priority>${p === '/' ? '1.0' : p.startsWith('/legal') ? '0.3' : '0.8'}</priority></url>`).join('\n')}\n</urlset>\n`;
}

export function robotsTxt() {
  return `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /chat/\nDisallow: /webhooks/\nDisallow: /tools/\nDisallow: /r/\nDisallow: /signup\n\nSitemap: ${url('/sitemap.xml')}\n`;
}

export function siteRouter() {
  const r = express.Router();
  const html = (res, body, status = 200) => res.status(status).type('html').set('Cache-Control', 'public, max-age=300').send(body);
  // the home page's hero video, poster and loader script (public/media; an AI-generated clip, see public/media/media.json)
  r.use('/media', express.static(fileURLToPath(new URL('../public/media', import.meta.url)), { maxAge: '7d', index: false, fallthrough: false }));
  r.use(instantDemoRouter(layout)); // /try – your assistant in 60 seconds
  r.use(platformHelpRouter(layout)); // /guides – how to use the product
  r.use(scenariosRouter(layout, { siteChatOn: () => !!siteChatTenant() })); // /examples – scripted scenarios through the real engine, sample business
  r.use(feeCheckerRouter(layout)); // /whatsapp-fee-checker – what your current provider adds on top of Meta
  r.get('/', (req, res) => html(res, home()));
  r.get('/pricing', (req, res) => html(res, pricing()));
  r.get('/takeaways', (req, res) => html(res, takeaways()));
  r.get('/trades', (req, res) => html(res, trades()));
  r.get('/salons', (req, res) => html(res, salons()));
  for (const key of Object.keys(VERTICALS)) r.get(`/for-${key}`, (req, res) => html(res, vertical(key)));
  r.get('/whatsapp-cost-calculator', (req, res) => html(res, calculator(req.query)));
  r.get('/commission-calculator', (req, res) => html(res, commissionCalculator()));
  r.get('/demo', (req, res) => html(res, demo()));
  for (const c of COMPARISONS) r.get(`/${c.slug}`, (req, res) => html(res, comparePage(comparison(c.slug))));
  r.get('/sitemap.xml', (req, res) => res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(sitemapXml()));
  r.get('/robots.txt', (req, res) => res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(robotsTxt()));

  const form = express.urlencoded({ extended: false, limit: '20kb' });
  const limiter = rateLimit({ windowMs: 3600000, max: 8 });
  r.post('/demo', limiter, form, async (req, res) => {
    const b = req.body || {};
    if (b.company_website) return html(res, demo({ sent: true })); // bot trap
    const email = clean(b.email);
    if (!clean(b.name) || !clean(b.business) || !isEmail(email)) return html(res, demo({ error: 'Please fill in your name, business name and a valid email.' }), 400);
    const id = saveLead('demo', b);
    if (config.supportEmail) {
      const lines = [['Name', b.name], ['Business', b.business], ['Email', email], ['Phone', b.phone], ['Website', b.website], ['Message', b.message]].filter(([, v]) => clean(v));
      sendEmail({ to: config.supportEmail, replyTo: email, subject: `Demo request: ${clean(b.business, 80)}`, text: lines.map(([k, v]) => `${k}: ${String(v).trim()}`).join('\n') + `\n\nLead #${id}. Reply to this email to answer them.`, html: `<h2>New demo request</h2><table>${lines.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(String(v).trim())}</td></tr>`).join('')}</table><p>Lead #${id}. Reply to this email to answer them.</p>` }).catch(() => {});
    }
    html(res, demo({ sent: true }));
  });
  r.post('/calculator-email', limiter, form, express.json({ limit: '10kb' }), async (req, res) => {
    const b = req.body || {};
    const wantsJson = /json/.test(req.get('accept') || '');
    const done = (ok, error) => (wantsJson ? res.status(ok ? 200 : 400).json({ ok, error }) : res.redirect(303, `/whatsapp-cost-calculator?c=${calcInputs(b).customers}&r=${calcInputs(b).replies}&u=${calcInputs(b).updates}&m=${calcInputs(b).marketing}&cc=${calcInputs(b).country}`));
    if (b.company_website) return done(true);
    const email = clean(b.email);
    if (!isEmail(email)) return done(false, 'Please enter a valid email.');
    const i = calcInputs(b);
    const out = calculate(i);
    saveLead('calculator', { email }, { inputs: i, totalGbp: out.total });
    const link = url(`/whatsapp-cost-calculator?c=${i.customers}&r=${i.replies}&u=${i.updates}&m=${i.marketing}&cc=${i.country}`);
    const text = `Your estimated WhatsApp (Meta) bill: £${out.total.toFixed(2)} a month\n\n${out.lines.map((l) => `${l.label}: ${l.count.toLocaleString('en-GB')} × ${pence(l.rate)}${l.free ? ` (first ${l.free.toLocaleString('en-GB')} free)` : ''} = £${l.cost.toFixed(2)}`).join('\n')}\n\nRates checked on ${RATES_CHECKED_ON}. Meta bills you directly and changes rates from time to time.\n\nSee or change it: ${link}\n\n${brand()}${config.supportEmail ? ` · ${config.supportEmail}` : ''}`;
    const sent = await sendEmail({ to: email, replyTo: config.supportEmail, subject: `Your WhatsApp cost estimate: about £${Math.round(out.total)} a month`, text, html: `<div style="font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;max-width:560px">${resultHtml(i, out).replace(/class="[^"]*"/g, '')}<p>Rates checked on ${esc(RATES_CHECKED_ON)}. Meta bills you directly and changes rates from time to time.</p><p><a href="${esc(link)}">See or change your numbers</a></p><p>${esc(brand())}</p></div>` });
    done(sent.ok, sent.ok ? undefined : 'Sorry, we couldn\'t send email just now. Your result is saved in the link above.');
  });
  return r;
}

// ---------------- Delivery-app commission calculator (free tool) ----------------
// Rates as published or widely reported for the UK (checked Nov 2026). Shown as "about" – owners should check their own contract.
export const APP_RATES = [
  ['je-own', 'Just Eat – you deliver (about 14% + VAT)', 14],
  ['je-del', 'Just Eat – they deliver (about 30%)', 30],
  ['deliveroo', 'Deliveroo (about 25–35%)', 30],
  ['uber-del', 'Uber Eats – they deliver (30%)', 30],
  ['uber-own', 'Uber Eats – you deliver or pick-up (13%)', 13],
];

/** Monthly figures for the calculator (also used by its tests). */
export function commissionSums({ ordersPerWeek = 100, avgOrder = 25, rate = 14, movePct = 30, plan = 79, cardPct = 1.5, cardFixed = 0.2, metaPerOrder = 0.1 } = {}) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const orders = Math.max(0, Number(ordersPerWeek) || 0) * 52 / 12;
  const sales = orders * Math.max(0, Number(avgOrder) || 0);
  const commission = sales * Math.min(Math.max(Number(rate) || 0, 0), 60) / 100;
  const moved = orders * Math.min(Math.max(Number(movePct) || 0, 0), 100) / 100;
  const movedSales = moved * (Number(avgOrder) || 0);
  const saved = movedSales * (Number(rate) || 0) / 100;
  const ourCost = (Number(plan) || 0) + movedSales * cardPct / 100 + moved * cardFixed + moved * metaPerOrder;
  return { orders: r2(orders), sales: r2(sales), commission: r2(commission), moved: r2(moved), saved: r2(saved), ourCost: r2(ourCost), net: r2(saved - ourCost), yearNet: r2((saved - ourCost) * 12) };
}

function commissionCalculator() {
  const opts = APP_RATES.map(([k, l, v], i) => `<option value="${v}"${i === 0 ? ' selected' : ''}>${esc(l)}</option>`).join('');
  return layout('/commission-calculator', `
<section class="hero"><div class="wrap">
<h1>How much do delivery apps cost you?</h1>
<p class="lead">Put in your numbers. See what the apps take each month, and what you'd keep if some of your regulars ordered from you directly on WhatsApp instead.</p>
</div></section>
<section><div class="wrap grid">
<div class="card"><form id="cc" onsubmit="return false">
<label>Orders a week through the app<input name="o" type="number" min="0" value="100"></label>
<label>Average order (£)<input name="a" type="number" min="0" step="0.5" value="25"></label>
<label>App and plan<select name="r">${opts}<option value="custom">Other – type the %</option></select></label>
<label id="cw" hidden>Commission %<input name="rc" type="number" min="0" max="60" step="0.5" value="20"></label>
<label>Regulars who might order direct instead (%)<input name="m" type="number" min="0" max="100" value="30"></label>
<label>Our plan<select name="p"><option value="29">Starter £29</option><option value="79" selected>Pro £79</option><option value="249">Managed £249</option></select></label>
</form></div>
<div class="card" id="out" aria-live="polite"></div>
</div>
<div class="wrap"><p class="mute" style="font-size:13px">How it's worked out: orders a week × 52 ÷ 12. Direct orders cost you our monthly plan, card fees (Stripe's UK rate, 1.5% + 20p) and about 10p of WhatsApp messages per order. App rates are the ones published or widely reported in the UK; your own contract may differ (some add VAT, tablet rental or service fees). An estimate, not advice.</p>
<p><a class="btn" href="/try">Try your own assistant free</a> <a class="btn ghost" href="/pricing">See pricing</a></p></div></section>
<script>
(function(){
  var f=document.getElementById('cc'), out=document.getElementById('out');
  var gbp=function(n){return '£'+Math.round(n).toLocaleString('en-GB')};
  function calc(){
    var rate=f.r.value==='custom'?Number(f.rc.value):Number(f.r.value); document.getElementById('cw').hidden=f.r.value!=='custom';
    var orders=Math.max(0,Number(f.o.value)||0)*52/12, avg=Math.max(0,Number(f.a.value)||0), sales=orders*avg, commission=sales*rate/100;
    var moved=orders*Math.min(100,Math.max(0,Number(f.m.value)||0))/100, movedSales=moved*avg, saved=movedSales*rate/100;
    var cost=Number(f.p.value)+movedSales*0.015+moved*0.2+moved*0.1, net=saved-cost;
    out.innerHTML='<h2>Each month</h2><p>The app takes about <b style="font-size:26px">'+gbp(commission)+'</b> of your '+gbp(sales)+' in orders.</p>'
      +'<p>If '+Math.round(moved)+' of those orders came to you directly, you\\'d keep about <b>'+gbp(saved)+'</b> in commission, and pay about '+gbp(cost)+' for the plan, card fees and messages.</p>'
      +(net>0?'<p style="font-size:20px">✅ About <b>'+gbp(net)+' a month</b> better off – <b>'+gbp(net*12)+' a year</b>.</p>':'<p>At these numbers it doesn\\'t pay yet – fewer than '+Math.ceil(cost/Math.max(0.01,avg*rate/100))+' direct orders a month covers the cost. Try a different mix.</p>');
  }
  f.addEventListener('input',calc); f.addEventListener('change',calc); calc();
})();
</script>`, { title: 'Delivery app commission calculator', description: 'See what Just Eat, Deliveroo and Uber Eats take each month, and what you would keep by taking regular orders directly on WhatsApp.' });
}

/** The homepage assistant's knowledge, written from the website copy. Used when the operator creates it from Setup. */
export function siteAssistantKnowledge() {
  const r = getRates().GB;
  return {
    about: `${brand()} is an assistant for UK small businesses' websites and WhatsApp. It answers customer questions from the business's own website, price list and policies, takes orders, chases abandoned baskets, sends order updates, runs campaigns to opted-in customers, and hands over to a person when asked. It is set up for the business (done for you), usually in a day.`,
    faq: `Pricing: a Free plan for website chat only (do-it-yourself, 100 AI replies a month, no card, "Powered by" link; sign up at /signup?plan=free). Paid plans: no set-up fee on Starter and Pro (our AI sets it up, the team checks it); optional done-for-you set-up from £500 (standard on Managed). Monthly: Starter £29, Pro £79, Managed £249. Starter: website assistant, WhatsApp, 300 AI replies, products and knowledge base, email support. Pro adds order updates, cart recovery and campaigns with consent records, 3,000 AI replies. Managed: 20,000 AI replies, changes made for you monthly, same-day phone support. Prices exclude VAT where it applies. Monthly, cancel any time; a done-for-you set-up fee is non-refundable once the work is done. No cut of sales.
Meta fees: Meta bills the business directly for WhatsApp messages. In the UK: first ${FREE_SERVICE_PER_MONTH} replies a month free, then about ${pence(r.service)} each; order updates about ${pence(r.utility)}; marketing about ${pence(r.marketing)}. Most small businesses pay £0 to £30 a month. Calculator: ${url('/whatsapp-cost-calculator')}.
Trial: paid plans start with a ${config.trialDays}-day free trial, no card needed. Anyone can try their own assistant now by typing their website at /try (free, no sign-up). WhatsApp goes live once Meta has checked the business, usually a few days.
How it works: 1) we set it up from your website, price list and policies; 2) one line of code on your website, WhatsApp after Meta verification (we help); 3) every conversation lands in one inbox and you can step in from your phone.
WhatsApp Business app: you can keep using it on your phone; when you reply yourself, the assistant steps back.
It does not replace staff: it handles the repetitive questions so staff handle the rest.
Data: the business owns its data, can export or delete it, and we sign a DPA as data processor.
Takeaways: takes orders on WhatsApp with no commission per order; checks postcodes against delivery areas; knows opening hours; gives allergen information as written by the business and tells anyone with an allergy question to speak to the business directly.
To get started: book a 20-minute demo at ${url('/demo')}${config.contactPhone ? ` or call ${config.contactPhone}` : ''}${config.supportEmail ? ` or email ${config.supportEmail}` : ''}.`,
    instructions: 'You are answering visitors on our own sales website. Keep answers short. When someone is interested, suggest booking a demo at /demo. Never promise features or prices not listed here.',
  };
}
