import { config } from './config.js';

/*
 * One public website: the marketing pages move to MARKETING_SITE_URL (default https://growth.karatit.com).
 *
 * MARKETING_REDIRECTS=1 (or true) turns on permanent (301) redirects for the exact paths in MARKETING_REDIRECTS
 * below, GET/HEAD only, with or without a trailing slash, keeping the query string. Off by default: unset the
 * variable (or set it to 0) and restart to roll back. Only requests on this app's own host (the PUBLIC_URL host)
 * are redirected – a shop's custom domain is never touched. Everything the product itself needs (dashboard, chat,
 * widget, webhooks, APIs, receipts, legal pages…) is on NEVER_REDIRECT and is checked first, as a second guard.
 * See docs/ONE_SITE_CHANGES.md.
 */

/** Path on this app → path on the marketing site (a #fragment is allowed in Location). */
export const MARKETING_REDIRECTS = Object.freeze({
  '/': '/ai-assistant',
  '/how-it-works': '/ai-assistant#how-it-works', // not a page here today (the home page's #how-it-works section); kept for old links
  '/pricing': '/pricing#assistant',
  '/takeaways': '/for/takeaways',
  '/trades': '/for/plumbers',
  '/salons': '/for/hairdressers',
  '/for-cafes': '/for/cafes',
  '/for-florists': '/for/florists',
  '/for-garages': '/for/garages',
  '/for-cleaners': '/for/cleaners',
  '/for-shops': '/for/shops',
  '/for-clinics': '/for/therapists',
  '/commission-calculator': '/tools/commission-calculator',
  '/whatsapp-cost-calculator': '/tools/whatsapp-cost-calculator',
  '/whatsapp-fee-checker': '/tools/whatsapp-fee-checker',
  '/wati-alternative': '/compare/wati-alternative',
  '/interakt-alternative': '/compare/interakt-alternative',
  '/aisensy-alternative': '/compare/aisensy-alternative',
  '/examples': '/examples',
  '/demo': '/ai-assistant#demo',
});

/**
 * Never redirected, whatever the map says. "/x*" = /x and anything starting with /x; "/x/*" = anything under /x/;
 * otherwise the exact path (with or without a trailing slash).
 */
export const NEVER_REDIRECT = Object.freeze([
  '/admin*', '/signup', '/recover*', '/api/*', '/webhooks/*',
  '/chat*', '/chat-widget*', '/chat-files*', '/c/*', '/widget*',
  '/try', '/try/*', '/demo-tenants*',
  '/q/*', '/help/*', '/guides*', '/kitchen/*', '/kit/*', '/f/*', '/go/*', '/r/*', '/s/*', '/v/*', '/b/*',
  '/paid', '/oauth*', '/meta*', '/push*', '/events', '/inbound-forward', '/hooks*', '/tools/*', '/dify/*',
  '/health', '/csp-report', '/favicon.ico', '/robots.txt', '/sitemap.xml', '/legal/*',
  '/examples/*', // the scripted scenarios' JSON (/examples/<key>.json) used by the examples page
]);

export const redirectsOn = () => config.marketingRedirects === true;

/** Is this path protected from redirects? */
export function neverRedirect(path) {
  const p = String(path || '');
  return NEVER_REDIRECT.some((rule) => {
    if (rule.endsWith('/*')) return p.startsWith(rule.slice(0, -1)) && p.length > rule.length - 1; // something under it ("/examples/" alone is the page)
    if (rule.endsWith('*')) return p.startsWith(rule.slice(0, -1));
    return p === rule || p === `${rule}/`;
  });
}

/** The marketing-site path for a request path, or null. Accepts one trailing slash ("/pricing/"). */
export function redirectTarget(path) {
  const p = String(path || '');
  const key = p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
  if (neverRedirect(p) || neverRedirect(key)) return null;
  return Object.hasOwn(MARKETING_REDIRECTS, key) ? MARKETING_REDIRECTS[key] : null;
}

/** Absolute Location: marketing site + target path + the original query string (before any #fragment). */
export function redirectLocation(target, search = '') {
  const [p, frag] = String(target).split('#');
  const q = search && search !== '?' ? (search.startsWith('?') ? search : `?${search}`) : '';
  return `${config.marketingSiteUrl}${p}${q}${frag !== undefined ? `#${frag}` : ''}`;
}

const ownHost = () => { try { return new URL(config.publicUrl).hostname.toLowerCase(); } catch { return ''; } };

/** The public pricing page for the assistant on the marketing site (links that send people to "see pricing"). */
export const marketingPricingUrl = () => `${config.marketingSiteUrl}/pricing#assistant`;

/**
 * Express middleware. Does nothing unless MARKETING_REDIRECTS is on. Referral links (?ref=…) are left alone so
 * the referral is still remembered on this site before sign-up (src/referrals.js; the marketing site is another origin).
 */
export function marketingRedirectMiddleware() {
  return (req, res, next) => {
    if (!redirectsOn() || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    const host = String(req.hostname || '').toLowerCase();
    if (!host || host !== ownHost()) return next(); // custom domains (and anything else) are never redirected
    const target = redirectTarget(req.path);
    if (!target) return next();
    const qi = req.originalUrl.indexOf('?');
    const search = qi >= 0 ? req.originalUrl.slice(qi) : '';
    if (search && new URLSearchParams(search).has('ref')) return next();
    res.set('Cache-Control', 'public, max-age=3600');
    return res.redirect(301, redirectLocation(target, search));
  };
}
