import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeTenant, tenants } from './helpers.js';
import { createApp } from '../src/server.js';
import { config } from '../src/config.js';
import { MARKETING_REDIRECTS, NEVER_REDIRECT, neverRedirect, redirectTarget, redirectLocation, marketingPricingUrl } from '../src/marketingRedirects.js';
import { sitemapXml } from '../src/site.js';
import { poweredByUrl } from '../src/routes/webchat.js';

// PUBLIC_URL in tests is http://localhost:0 → the app's own host is "localhost"
let app, port;
before(async () => {
  app = createApp().listen(0);
  await new Promise((r) => app.once('listening', r));
  port = app.address().port;
});
after(() => app.close());
afterEach(() => { config.marketingRedirects = false; });

/** Raw request with any Host header (fetch can't set Host). Never follows redirects. */
const req = (method, path, { host = 'localhost', body, type = 'application/json' } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: host, ...(data ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: b }));
  });
  r.on('error', reject);
  if (data) r.write(data);
  r.end();
});

test('defaults: MARKETING_SITE_URL is growth.karatit.com, redirects are off', () => {
  assert.equal(config.marketingSiteUrl, 'https://growth.karatit.com');
  assert.equal(config.marketingRedirects, false);
  assert.equal(marketingPricingUrl(), 'https://growth.karatit.com/pricing#assistant');
  assert.equal(poweredByUrl('shop-1'), 'https://growth.karatit.com/ai-assistant?utm_source=widget&utm_medium=powered_by&utm_campaign=free_plan&ref=chat-shop-1');
  const prev = config.marketingSiteUrl;
  config.marketingSiteUrl = 'https://example.test';
  try {
    assert.equal(marketingPricingUrl(), 'https://example.test/pricing#assistant');
    assert.match(poweredByUrl('x'), /^https:\/\/example\.test\/ai-assistant\?/);
  } finally { config.marketingSiteUrl = prev; }
});

test('the Growth plan is shown as "Pro"; the plan key stays growth', () => {
  assert.equal(tenants.PLANS.growth.label, 'Pro');
  assert.equal(tenants.PLANS.growth.priceGbp, 79);
  assert.ok(!Object.hasOwn(tenants.PLANS, 'Pro'));
});

test('redirects off (default): marketing pages are served here, no 301', async () => {
  for (const p of ['/', '/pricing', '/takeaways', '/demo', '/examples']) {
    const r = await req('GET', p);
    assert.equal(r.status, 200, p);
  }
  assert.match(sitemapXml(), /<loc>http:\/\/localhost:0\/pricing<\/loc>/);
});

test('redirects on: every mapped path 301s to the marketing site, with and without a trailing slash, query kept', async () => {
  config.marketingRedirects = true;
  const expected = {
    '/': '/ai-assistant', '/pricing': '/pricing#assistant', '/takeaways': '/for/takeaways', '/trades': '/for/plumbers', '/salons': '/for/hairdressers',
    '/for-cafes': '/for/cafes', '/for-florists': '/for/florists', '/for-garages': '/for/garages', '/for-cleaners': '/for/cleaners', '/for-shops': '/for/shops', '/for-clinics': '/for/therapists',
    '/commission-calculator': '/tools/commission-calculator', '/whatsapp-cost-calculator': '/tools/whatsapp-cost-calculator', '/whatsapp-fee-checker': '/tools/whatsapp-fee-checker',
    '/wati-alternative': '/compare/wati-alternative', '/interakt-alternative': '/compare/interakt-alternative', '/aisensy-alternative': '/compare/aisensy-alternative',
    '/examples': '/examples', '/demo': '/ai-assistant#demo', '/how-it-works': '/ai-assistant#how-it-works',
  };
  assert.deepEqual(MARKETING_REDIRECTS, expected);
  for (const [from, to] of Object.entries(expected)) {
    const r = await req('GET', from);
    assert.equal(r.status, 301, from);
    assert.equal(r.location, `https://growth.karatit.com${to}`, from);
    if (from !== '/') {
      const s = await req('GET', `${from}/`);
      assert.equal(s.status, 301, `${from}/`);
      assert.equal(s.location, `https://growth.karatit.com${to}`);
    }
  }
  // the query string is kept (before any #fragment)
  assert.equal((await req('GET', '/pricing?utm_source=x&a=1')).location, 'https://growth.karatit.com/pricing?utm_source=x&a=1#assistant');
  assert.equal((await req('GET', '/whatsapp-cost-calculator?n=200&m=marketing')).location, 'https://growth.karatit.com/tools/whatsapp-cost-calculator?n=200&m=marketing');
  assert.equal((await req('GET', '/?utm_campaign=y')).location, 'https://growth.karatit.com/ai-assistant?utm_campaign=y');
  assert.equal((await req('HEAD', '/takeaways')).status, 301);
  // referral links stay here so the referral is remembered before sign-up
  assert.equal((await req('GET', '/?ref=PARTNER1')).status, 200);
  // only GET/HEAD: the demo booking form and the fee checker still post here
  assert.notEqual((await req('POST', '/demo', { body: 'name=x', type: 'application/x-www-form-urlencoded' })).status, 301);
  assert.notEqual((await req('POST', '/whatsapp-fee-checker', { body: 'x=1', type: 'application/x-www-form-urlencoded' })).status, 301);
  // MARKETING_SITE_URL is honoured
  const prev = config.marketingSiteUrl;
  config.marketingSiteUrl = 'https://karat.example';
  try { assert.equal((await req('GET', '/salons')).location, 'https://karat.example/for/hairdressers'); } finally { config.marketingSiteUrl = prev; }
});

test('redirects on: product routes are never redirected', async () => {
  config.marketingRedirects = true;
  const t = makeTenant();
  const checks = [
    ['GET', '/health'], ['GET', '/try'], ['POST', '/try'], ['GET', '/try/abc123'], ['GET', `/chat-widget/${t.id}.js`], ['GET', '/chat-widget/x.js'],
    ['GET', `/chat/${t.id}/history?sessionId=abcdefghijklmnop`], ['POST', `/chat/${t.id}/message`], ['GET', '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1'],
    ['POST', '/webhooks/whatsapp'], ['GET', '/legal/terms'], ['GET', '/legal/privacy'], ['GET', '/legal/dpa'], ['GET', '/api/tenants'], ['GET', '/api/internal/demo-tenants'],
    ['GET', '/admin/'], ['GET', '/signup'], ['GET', '/recover'], ['GET', '/sitemap.xml'], ['GET', '/robots.txt'], ['GET', '/favicon.ico'], ['GET', '/guides'],
    ['GET', `/help/${t.id}`], ['GET', '/q/nope'], ['GET', '/r/nope'], ['GET', `/s/${t.id}`], ['GET', '/go/nope'], ['GET', '/kitchen/x'], ['GET', '/f/x/y.jpg'],
    ['GET', '/paid'], ['GET', '/tools/x'], ['GET', '/dify/store-tools.openapi.json'], ['GET', '/examples/takeaway.json'], ['POST', '/csp-report'],
  ];
  for (const [m, p] of checks) {
    const r = await req(m, p, m === 'POST' ? { body: {} } : {});
    assert.ok(!(r.status === 301 && /growth\.karatit\.com/.test(r.location || '')), `${m} ${p} must not go to the marketing site (got ${r.status} ${r.location || ''})`);
  }
  assert.equal((await req('GET', '/legal/terms')).status, 200);
  assert.equal((await req('GET', `/chat-widget/${t.id}.js`)).status, 200);
  assert.equal((await req('GET', '/health')).status, 200);
  assert.equal((await req('GET', '/try')).status, 200);
  // the never list wins over the map, and no mapped path is on it
  for (const p of Object.keys(MARKETING_REDIRECTS)) assert.equal(neverRedirect(p), false, p);
  for (const p of ['/api/x', '/admin', '/admin/x', '/webhooks/whatsapp', '/chat-widget/a.js', '/try', '/try/', '/try/x', '/demo-tenants', '/legal/terms', '/q/t', '/hooks/missed-call/x', '/examples/a.json']) assert.equal(redirectTarget(p), null, p);
  assert.ok(NEVER_REDIRECT.includes('/legal/*'));
  assert.equal(redirectTarget('/examples/'), '/examples');
  assert.equal(redirectLocation('/pricing#assistant', '?a=1'), 'https://growth.karatit.com/pricing?a=1#assistant');
});

test('redirects on: a shop\'s custom domain (or any other host) is never redirected', async () => {
  config.marketingRedirects = true;
  makeTenant({ business: { customDomain: 'shop.example.co.uk' } });
  const home = await req('GET', '/', { host: 'shop.example.co.uk' });
  assert.equal(home.status, 200); // the shop's storefront
  for (const p of ['/pricing', '/demo', '/takeaways']) assert.notEqual((await req('GET', p, { host: 'shop.example.co.uk' })).status, 301, p);
  assert.notEqual((await req('GET', '/pricing', { host: 'other.example' })).status, 301);
  assert.equal((await req('GET', '/pricing', { host: 'localhost' })).status, 301); // the app's own host does
});

test('sitemap: with redirects on, redirected pages are dropped and the legal pages stay', () => {
  assert.match(sitemapXml(), /\/takeaways</);
  config.marketingRedirects = true;
  const xml = sitemapXml();
  for (const p of ['/pricing', '/takeaways', '/demo', '/examples', '/wati-alternative', '/for-cafes']) assert.doesNotMatch(xml, new RegExp(`<loc>http://localhost:0${p}</loc>`), p);
  assert.doesNotMatch(xml, /<loc>http:\/\/localhost:0\/<\/loc>/);
  for (const p of ['/legal/privacy', '/legal/terms', '/legal/dpa', '/try']) assert.match(xml, new RegExp(`<loc>http://localhost:0${p}</loc>`), p);
});
