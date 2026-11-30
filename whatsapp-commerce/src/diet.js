/*
 * Dietary and allergen filters – only from what the owner has entered on each product (built-in catalogue:
 * product.dietary = ['vegan', 'gluten-free', …], product.allergens = ['milk', 'gluten', …]). Nothing is guessed:
 *  - "vegan options?" → products the owner marked vegan;
 *  - "dairy free?" / "nut free?" → products whose allergen list the owner filled in and which don't contain it
 *    (a product with no allergen list is never shown as free from anything);
 *  - every answer ends with "tell us about any allergy before you order" (UK FSA guidance for food sold at a distance).
 */
export const UK_ALLERGENS = ['celery', 'gluten', 'crustaceans', 'eggs', 'fish', 'lupin', 'milk', 'molluscs', 'mustard', 'nuts', 'peanuts', 'sesame', 'soya', 'sulphites'];

const TAGS = { vegan: /\bvegan\b/, vegetarian: /\bveggie|vegetarian\b/, 'gluten-free': /\bgluten[- ]?free|coeliac|celiac\b/, halal: /\bhalal\b/, 'dairy-free': /\bdairy[- ]?free|lactose[- ]?free\b/, 'nut-free': /\bnut[- ]?free\b/, 'egg-free': /\begg[- ]?free\b/ };
const FREE_FROM = { 'dairy-free': ['milk'], 'nut-free': ['nuts', 'peanuts'], 'egg-free': ['eggs'], 'gluten-free': ['gluten'] };

/** Which diet the customer is asking about ("any vegan options?"), or null. Only short questions. */
export function dietAsked(text) {
  const t = String(text || '').toLowerCase();
  if (t.length > 120) return null;
  for (const [tag, re] of Object.entries(TAGS)) if (re.test(t) && /\b(option|options|any|have|got|do you|menu|dishes|food|items?|choices?|suitable|free)\b|\?$/.test(t)) return tag;
  return null;
}

/** Products the owner marked for this diet (or confirmed free from the allergen). */
export function suitable(products, tag) {
  return products.filter((p) => {
    if ((p.dietary || []).includes(tag)) return true;
    const avoid = FREE_FROM[tag];
    return avoid && Array.isArray(p.allergens) && !p.allergens.some((a) => avoid.includes(a));
  });
}

/** "🥗 Vegan · Contains: milk, gluten" for a product view ('' when the owner gave nothing). */
export function dietLine(p) {
  const d = (p.dietary || []).map((x) => x.replace(/^./, (c) => c.toUpperCase())).join(' · ');
  const a = Array.isArray(p.allergens) ? (p.allergens.length ? `Contains: ${p.allergens.join(', ')}` : 'No listed allergens') : '';
  return [d && `🥗 ${d}`, a && `⚠️ ${a}`].filter(Boolean).join('\n');
}

export const ALLERGY_NOTE = 'If you have an allergy, please tell us before you order – recipes and kitchens can change.';
