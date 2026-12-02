import { config } from './config.js';
import { getDb } from './db.js';
import { getTenant, updateTenantSettings } from './tenants.js';

/*
 * Real Google stars in the chat: "⭐ 4.7 on Google (312 reviews)" in the menu and the website chat header, the
 * rating and one short real review when a customer asks "are you any good?", and the figures in the AI's shop facts.
 * Reviews sell (Spiegel Research Center: 5 reviews make a purchase ~270% more likely than none), but only real
 * ones count, so nothing is shown without real figures:
 *   - from Google: the platform's Places API key (Setup → googlePlacesKey) finds the business by name + address
 *     (checked against its website) or by the Place ID the owner pastes, and re-reads it weekly;
 *   - or typed in by the owner from their Google profile (rating + count, optionally one review).
 * Shown only at 4.0★ or better with 5+ reviews: below that it puts people off rather than reassuring them.
 * settings.reviews = { enabled, placeId, rating, count, url, quote, quoteBy, source: 'google'|'owner', fetchedAt }
 */

export const MIN_RATING = 4, MIN_COUNT = 5;
const WEEK = 7 * 24 * 3600 * 1000;
const PLACES = 'https://places.googleapis.com/v1';

export function reviewFigures(S) {
  const R = S?.reviews || {};
  if (R.enabled === false) return null;
  const rating = Math.round(Number(R.rating) * 10) / 10, count = Math.floor(Number(R.count));
  if (!(rating >= MIN_RATING && rating <= 5) || !(count >= MIN_COUNT)) return null;
  const url = /^https:\/\//.test(String(R.url || '')) ? String(R.url) : '';
  const quote = String(R.quote || '').trim().slice(0, 240);
  return { rating, count, url, quote, quoteBy: String(R.quoteBy || '').trim().slice(0, 40), source: R.source === 'google' ? 'google' : 'owner' };
}

const n = (x) => x.toLocaleString('en-GB');
/** "⭐ 4.7 on Google (312 reviews)", or '' when there's nothing real (or good enough) to show. */
export function starsLine(S) {
  const f = reviewFigures(S);
  return f ? `⭐ ${f.rating.toFixed(1)} on Google (${n(f.count)} reviews)` : '';
}
/** Short form for the website chat header. */
export function starsBadge(S) {
  const f = reviewFigures(S);
  return f ? `⭐ ${f.rating.toFixed(1)} on Google (${n(f.count)})` : null;
}

// "are you any good?", "what are your reviews like", "is this legit" – not "I want to leave a review"
export const REVIEWS_Q = /\b(reviews?|ratings?|rated|stars?|trust ?pilot|legit|legitimate|trustworthy|reputable|reliable|any good|scam)\b/i;
const LEAVING = /\b(leave|write|left|give|post)\b.{0,20}\b(a |my )?(review|rating|stars?)\b/i;
export const asksAboutReviews = (text) => REVIEWS_Q.test(String(text || '')) && !LEAVING.test(String(text || '')) && String(text || '').length < 140;

/** The reply to "are you any good?" → a message, or null when there are no real figures. */
export function reviewsReply(S) {
  const f = reviewFigures(S);
  if (!f) return null;
  const name = S.business?.name || 'us';
  const text = `${starsLine(S)} – thank you to everyone who's reviewed ${name}! 🙏${f.quote ? `\n\n_“${f.quote}”_${f.quoteBy ? ` – ${f.quoteBy}` : ''}` : ''}`;
  return f.url ? { type: 'cta', text, buttonText: 'Read the reviews', url: f.url } : { type: 'text', text };
}

/** One line for the AI's shop facts. */
export function reviewsFact(S) {
  const f = reviewFigures(S);
  return f ? `Google rating: ${f.rating.toFixed(1)} out of 5 from ${n(f.count)} reviews${f.quote ? ` (one review says: "${f.quote}")` : ''}. Mention it when someone asks if the business is any good, trustworthy or well reviewed – never make up other reviews.` : '';
}

// ---------- reading Google ----------
const host = (u) => { try { return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

/** A review worth quoting: 5★, real words, not too long. */
export function pickQuote(reviews = []) {
  const ok = reviews.map((r) => ({ text: String(r?.originalText?.text || r?.text?.text || '').replace(/\s+/g, ' ').trim(), by: String(r?.authorAttribution?.displayName || '').split(' ')[0], rating: Number(r?.rating) }))
    .filter((r) => r.rating === 5 && r.text.length >= 30 && r.text.length <= 240 && !/https?:|www\./i.test(r.text));
  ok.sort((a, b) => Math.abs(a.text.length - 120) - Math.abs(b.text.length - 120));
  return ok[0] || null;
}

async function places(path, { method = 'GET', body, fields }) {
  const res = await fetch(`${PLACES}${path}`, {
    method, signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': config.googlePlacesKey, 'X-Goog-FieldMask': fields },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error?.message || `Google said ${res.status}`);
  return j;
}

/** Find the business on Google by its name and address, only accepting a result whose website matches. → place id */
export async function findPlace(S) {
  const site = host(S.business?.website || S.knowledge?.url || '');
  const q = [S.business?.name, S.business?.address || S.ordering?.pickupAddress || ''].filter(Boolean).join(', ');
  if (!q || !site) return null;
  const j = await places('/places:searchText', { method: 'POST', body: { textQuery: q, regionCode: 'GB', pageSize: 5 }, fields: 'places.id,places.websiteUri' });
  return (j.places || []).find((p) => p.websiteUri && host(p.websiteUri) === site)?.id || null;
}

/** Re-read a shop's Google rating. → { ok, rating?, count?, reason? } */
export async function refreshReviews(tenantId) {
  const t = getTenant(tenantId);
  if (!t) return { ok: false, reason: 'No such business' };
  const R = t.settings.reviews || {};
  if (!config.googlePlacesKey) return { ok: false, reason: 'Google look-ups are not set up on this platform – type your rating in instead.' };
  if (R.enabled === false) return { ok: false, reason: 'Switched off' };
  try {
    const placeId = String(R.placeId || '').trim() || await findPlace(t.settings);
    if (!placeId) {
      updateTenantSettings(tenantId, { reviews: { fetchedAt: new Date().toISOString(), lastError: 'Not found on Google – paste your Place ID' } });
      return { ok: false, reason: 'We couldn\'t find you on Google by name and address. Paste your Google Place ID instead.' };
    }
    const p = await places(`/places/${encodeURIComponent(placeId)}`, { fields: 'id,rating,userRatingCount,googleMapsUri,reviews' });
    const q = pickQuote(p.reviews);
    updateTenantSettings(tenantId, { reviews: {
      placeId, source: 'google', rating: Number(p.rating) || null, count: Number(p.userRatingCount) || 0, url: p.googleMapsUri || R.url || '',
      ...(q ? { quote: q.text, quoteBy: q.by } : {}), fetchedAt: new Date().toISOString(), lastError: null,
    } });
    return { ok: true, rating: Number(p.rating) || null, count: Number(p.userRatingCount) || 0 };
  } catch (e) {
    updateTenantSettings(tenantId, { reviews: { fetchedAt: new Date().toISOString(), lastError: String(e.message).slice(0, 200) } });
    return { ok: false, reason: e.message };
  }
}

/** Weekly: re-read every active shop that reads its rating from Google (or hasn't been looked up yet). */
export async function runReviewRefresh(now = Date.now()) {
  if (!config.googlePlacesKey) return 0;
  const rows = getDb().prepare('SELECT id FROM tenants WHERE active = 1').all();
  let done = 0;
  for (const { id } of rows) {
    const S = getTenant(id)?.settings || {};
    const R = S.reviews || {};
    if (R.enabled === false || R.source === 'owner' || (R.rating && R.source !== 'google') || (R.fetchedAt && now - Date.parse(R.fetchedAt) < WEEK)) continue;
    if (!R.placeId && !S.business?.website) continue;
    await refreshReviews(id);
    if (++done >= 50) break; // spread a big platform over several runs
  }
  return done;
}
