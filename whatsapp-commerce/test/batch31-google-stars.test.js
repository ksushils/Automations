// Real Google stars in the chat: only real figures, only when good enough; read from Google by name + website.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, tenants } = await import('./helpers.js');
const { config } = await import('../src/config.js');
const sp = await import('../src/socialProof.js');

const texts = (r) => r.map((m) => m.text || '').join('\n');

test('nothing shown without real figures, below 4.0★ or under 5 reviews', () => {
  assert.equal(sp.starsLine({}), '');
  assert.equal(sp.starsLine({ reviews: { rating: 3.9, count: 200 } }), '');
  assert.equal(sp.starsLine({ reviews: { rating: 4.8, count: 4 } }), '');
  assert.equal(sp.starsLine({ reviews: { rating: 4.8, count: 1312, enabled: false } }), '');
  assert.equal(sp.starsLine({ reviews: { rating: 4.66, count: 1312 } }), '⭐ 4.7 on Google (1,312 reviews)');
  assert.equal(sp.starsBadge({ reviews: { rating: 5, count: 12 } }), '⭐ 5.0 on Google (12)');
});

test('"are you any good?" gets the rating, the quote and the link; "leave a review" does not', () => {
  assert.ok(sp.asksAboutReviews('are you any good?'));
  assert.ok(sp.asksAboutReviews('what are your reviews like'));
  assert.ok(sp.asksAboutReviews('is this legit'));
  assert.ok(!sp.asksAboutReviews('I want to leave a review'));
  const S = { business: { name: 'Karat Racing' }, reviews: { rating: 4.9, count: 210, url: 'https://maps.google.com/?cid=1', quote: 'Best day out ever, the instructors were brilliant.', quoteBy: 'Tom' } };
  const r = sp.reviewsReply(S);
  assert.equal(r.type, 'cta');
  assert.match(r.text, /⭐ 4\.9 on Google \(210 reviews\)[\s\S]*“Best day out ever, the instructors were brilliant\.”_ – Tom/);
  assert.equal(r.url, 'https://maps.google.com/?cid=1');
  assert.equal(sp.reviewsReply({ reviews: {} }), null);
  assert.match(sp.reviewsFact(S), /Google rating: 4\.9 out of 5 from 210 reviews/);
});

test('in the chat: stars on the menu, and the reply to "any good?"', async () => {
  const t = makeTenant({ reviews: { rating: 4.8, count: 96, url: 'https://maps.google.com/?cid=2' } });
  const wa = '447700931101';
  let r = await say(t, wa, 'menu');
  assert.match(texts(r), /⭐ 4\.8 on Google \(96 reviews\)/);
  r = await say(t, wa, 'are you any good?');
  assert.equal(r[0].type, 'cta');
  assert.match(r[0].text, /4\.8 on Google/);
  const plain = makeTenant();
  r = await say(plain, wa, 'menu');
  assert.doesNotMatch(texts(r), /on Google/);
});

test('pickQuote: a 5★ review of a sensible length, no links', () => {
  const rv = (rating, text, name = 'Ann Smith') => ({ rating, originalText: { text }, authorAttribution: { displayName: name } });
  assert.equal(sp.pickQuote([rv(4, 'Good but the wait was a bit long for us today.'), rv(5, 'Great!')]), null);
  const q = sp.pickQuote([rv(5, 'Lovely staff and the food arrived hot and on time, will order again.'), rv(5, 'See www.spam.com for deals and more stuff here')]);
  assert.deepEqual(q, { text: 'Lovely staff and the food arrived hot and on time, will order again.', by: 'Ann', rating: 5 });
});

test('refresh: finds the shop by name + address (website must match), then reads the rating', async () => {
  const t = makeTenant({ business: { name: 'Pizza Place', website: 'https://www.pizzaplace.co.uk', address: '1 High St, London' } });
  const calls = [];
  const real = globalThis.fetch;
  const old = config.googlePlacesKey;
  config.googlePlacesKey = 'test-key';
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null, key: opts.headers['X-Goog-Api-Key'] });
    if (String(url).endsWith('places:searchText')) return Response.json({ places: [{ id: 'wrong', websiteUri: 'https://other.com' }, { id: 'ChIJright', websiteUri: 'http://pizzaplace.co.uk/' }] });
    return Response.json({ id: 'ChIJright', rating: 4.6, userRatingCount: 321, googleMapsUri: 'https://maps.google.com/?cid=9', reviews: [{ rating: 5, originalText: { text: 'Proper Neapolitan pizza, friendly staff and quick delivery.' }, authorAttribution: { displayName: 'Raj P' } }] });
  };
  try {
    const out = await sp.refreshReviews(t.id);
    assert.deepEqual(out, { ok: true, rating: 4.6, count: 321 });
  } finally { globalThis.fetch = real; config.googlePlacesKey = old; }
  assert.equal(calls[0].body.textQuery, 'Pizza Place, 1 High St, London');
  assert.equal(calls[0].key, 'test-key');
  assert.match(calls[1].url, /\/places\/ChIJright$/);
  const R = tenants.getTenant(t.id).settings.reviews;
  assert.equal(R.placeId, 'ChIJright');
  assert.equal(R.source, 'google');
  assert.equal(R.quoteBy, 'Raj');
  assert.equal(sp.starsLine(tenants.getTenant(t.id).settings), '⭐ 4.6 on Google (321 reviews)');
});

test('refresh: no key or not found → a plain reason, nothing invented', async () => {
  const t = makeTenant({ business: { name: 'Nowhere Ltd', website: 'https://nowhere.example' } });
  const old = config.googlePlacesKey;
  config.googlePlacesKey = '';
  assert.match((await sp.refreshReviews(t.id)).reason, /type your rating in/);
  config.googlePlacesKey = 'k';
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ places: [{ id: 'x', websiteUri: 'https://someone-else.com' }] });
  try { assert.match((await sp.refreshReviews(t.id)).reason, /Place ID/); } finally { globalThis.fetch = real; config.googlePlacesKey = old; }
  assert.equal(sp.starsLine(tenants.getTenant(t.id).settings), '');
});
