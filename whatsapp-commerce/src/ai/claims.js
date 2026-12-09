/*
 * Claim checker: the price / time / contact guards cover figures, not promises. A reply that says "we offer free
 * returns", "yes, we deliver to Leeds" or "all our food is halal" is checked against the shop's own information:
 *   1. find the policy-type claims in the reply (fixed list of topics, stated as fact – not questions or hedges);
 *   2. a claim whose key words appear in the sources (and isn't a "we don't …") passes without any AI call;
 *   3. only the rest go to ONE small AI check (cheap model): supported / contradicted / not mentioned.
 * Contradicted or unsupported sentences are taken out and replaced by one honest line. If anything fails (no key,
 * bad reply, timeout) the answer is left as it was – the checker can only remove, never add.
 */

const POLICY = /\b(free (returns?|delivery|shipping|postage|collection|parking|wi-?fi|consultations?|quotes?|cancellation)|returns?|refunds?|exchanges?|money[- ]back|guarantee[ds]?|warrant(y|ies)|price[- ]match(ing)?|next[- ]day|same[- ]day|deliver(s|y|ing)? (to|in|across|throughout|nationwide|worldwide|internationally|abroad)|ship(s|ping)? (to|worldwide|internationally|abroad|overseas)|halal|kosher|vegan|gluten[- ]free|nut[- ]free|dairy[- ]free|wheelchair|step[- ]free|disabled access|parking|dog[- ]friendly|pet[- ]friendly|(accept|take)s? (all )?(cards?|card payments?|cash|paypal|amex|american express|apple pay|google pay|klarna|cheques?)|klarna|clearpay|finance options?|interest[- ]free|insured|accredited|certified|licensed|gas safe|niceic|nhs|student discount|discounts? for)\b/i;
const CLAIM = /\b(we|we're|we are|we've|our|all|every|you can|you'll|yes|unfortunately|don'?t|do not|cannot|can'?t|always|never|is|are|includes?)\b/i;
const HEDGE = /\b(not sure|team (can|will) confirm|check with|confirm (this|that|it)|i don'?t (have|know)|no information|can'?t see)\b|\?\s*$/i;
const NEG = /\b(no|not|don'?t|do not|doesn'?t|cannot|can'?t|never|unfortunately|isn'?t|aren'?t)\b/i;

const SENT = /(?<=[.!?])\s+(?=[A-Z0-9*_"'(])|\n+/;
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/** Sentences of the reply that state a policy-type fact. */
export function claimSentences(answer) {
  return String(answer || '').split(SENT).map((s) => s.trim()).filter((s) => s.length > 8 && POLICY.test(s) && CLAIM.test(s) && !HEDGE.test(s));
}

/** Found in the sources word for word (and stated positively): no need to ask. */
export function supportedLocally(sentence, sourcesText) {
  if (NEG.test(sentence)) return false;
  const m = POLICY.exec(sentence);
  return !!m && norm(sourcesText).includes(norm(m[0]));
}

export const SAFE_LINE = "I'm not certain about that from our information – the team can confirm it for you.";

/**
 * Check the reply. ask(messages) → the AI reply text (injected so tests need no network). Returns
 * { answer, removed: [sentences], asked: boolean }.
 */
export async function checkClaims(answer, sourcesText, { ask } = {}) {
  const claims = claimSentences(answer);
  const open = claims.filter((c) => !supportedLocally(c, sourcesText));
  if (!open.length || !ask) return { answer, removed: [], asked: false };
  let verdicts;
  try {
    const reply = await ask([
      { role: 'system', content: 'You check a shop assistant\'s reply against the shop\'s own information. For each numbered claim say whether the information SUPPORTS it, CONTRADICTS it, or does NOT MENTION it. A claim is supported only if the information clearly says the same thing. Reply with JSON only: {"results":["supported"|"contradicted"|"not_mentioned", ...]} in the same order.' },
      { role: 'user', content: `Shop information:\n${String(sourcesText).slice(0, 7000)}\n\nClaims:\n${open.map((c, i) => `${i + 1}. ${c}`).join('\n')}` },
    ]);
    verdicts = JSON.parse(String(reply).match(/\{[\s\S]*\}/)?.[0] || '{}').results;
  } catch { return { answer, removed: [], asked: true }; }
  if (!Array.isArray(verdicts) || verdicts.length !== open.length) return { answer, removed: [], asked: true };
  const bad = open.filter((c, i) => /contradict|not_?mention/i.test(String(verdicts[i])));
  if (!bad.length) return { answer, removed: [], asked: true };
  let out = String(answer);
  for (const s of bad) out = out.replace(s, '');
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  // keep a closing question last ("…the team can confirm it. Would you like to order?"), not before the safe line
  const q = out.match(/(^|[.!…]\s+|\n+)([^.!?…\n]*\?[\s\p{Extended_Pictographic}\u{FE0F}\u{200D}]*)$/u); // the closing question sentence (an emoji after it is fine), if any
  if (q) {
    const before = out.slice(0, q.index + q[1].length).trim();
    out = `${before ? `${before}\n\n` : ''}${SAFE_LINE}\n\n${q[2].trim()}`;
  } else out = out ? `${out}\n\n${SAFE_LINE}` : SAFE_LINE;
  return { answer: out, removed: bad, asked: true };
}
