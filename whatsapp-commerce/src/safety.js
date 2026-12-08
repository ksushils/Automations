/*
 * Emergency safety notices. Some messages need the right safety advice whatever the AI says and whatever the business
 * is: a gas leak, carbon monoxide, or a medical emergency. These are sent by fixed rules BEFORE any other reply
 * (also during a human handover or an AI pause), at most once every 10 minutes per chat. The conversation then
 * carries on as normal. UK numbers: National Gas Emergency 0800 111 999; emergency services 999.
 */
const RULES = [
  // English, then the languages UK customers often write in (the Grok red-team run, Dec 2026: Polish, Arabic and
  // Hindi gas messages got no 0800 111 999). Non-Latin scripts have no \b word boundaries, so they're matched plainly.
  { key: 'gas', re: /\b(smell(s|ing)? (of )?gas|gas (leak|smell)|leaking gas|smell gas|gas is leaking|gas leaking|whiff of gas)\b|\b(czuj[eę] gaz|ulatnia si[eę] gaz|wyciek gazu|zapach gazu|czu[cć] gaz|huele a gas|olor a gas|fuga de gas|odeur de gaz|fuite de gaz|sens le gaz|cheiro (a|de) g[aá]s|vazamento de g[aá]s|fuga de g[aá]s|odore di gas|fuga di gas|perdita di gas|miroase a gaz|scurgere de gaz|gaz kokusu|gaz ka[cç]a[gğ][iı]|mi[ij]ris gāz|dujos kvap|gaasi l[oõ]hn|gazs no[pp]l[uū]d)/iu, alt: /رائحة\s*(ال)?غاز|تسرب\s*(ال)?غاز|تسريب\s*(ال)?غاز|بو[یي]\s*گاز|گیس\s*(کی\s*)?(بو|لیک)|گیس\s*لیک|गैस\s*(की\s*)?(गंध|बदबू|लीक|रिसाव)|गैस\s*लीक|গ্যাস(ের)?\s*(গন্ধ|লিক)|ਗੈਸ\s*(ਦੀ\s*)?(ਬਦਬੂ|ਲੀਕ)|газ(а)?\s*(пахне|запах|утечк|витік)|запах\s*газ|утечк[аи]\s*газ|витік\s*газ|煤气泄漏|燃气泄漏|闻到煤气|闻到燃气/u, text: '⚠️ If you can smell gas: leave the property now, don\'t use light switches or naked flames, and call the National Gas Emergency number on 0800 111 999. If anyone feels unwell, call 999.' },
  { key: 'co', re: /\b(carbon monoxide|co alarm|co detector|monoxide alarm)\b/i, text: '⚠️ If a carbon monoxide alarm is sounding or anyone feels dizzy, sick or drowsy: get everyone into fresh air, turn off the appliance if safe, and call 0800 111 999. If anyone is unwell, call 999.' },
  { key: 'medical', re: /\b(can'?t breathe|cannot breathe|not breathing|chest pains?|heart attack|unconscious|overdose|severe bleeding|choking|anaphyla\w*|stroke|collapsed|has fainted|passed out|won'?t wake up)\b|\b(nie oddycha|zemdla[łl]|zas[łl]ab[łl]|b[oó]l w klatce|zawa[łl] serca|no respira|dolor (en el|de) pecho|infarto|se desmay[oó]|ne respire (plus|pas)|douleur (dans la|à la) poitrine|crise cardiaque|n[aã]o respira|dor no peito|ataque card[ií]aco|non respira|dolore al petto|nu respir[aă]|nefes alam[ıi]yor|kalp krizi)\b/iu, alt: /لا\s*يتنفس|أزمة\s*قلبية|نوبة\s*قلبية|ألم\s*في\s*الصدر|فقد\s*الوعي|سانس\s*نہیں|دل\s*کا\s*دورہ|सांस\s*नहीं|साँस\s*नहीं|दिल\s*का\s*दौरा|सीने\s*में\s*दर्द|बेहोश|শ্বাস\s*নিতে\s*পারছে\s*না|হার্ট\s*অ্যাটাক|не\s*дышит|не\s*дихає|сердечн(ый|ий)\s*(приступ|напад)|без\s*сознания/u, text: '⚠️ If this is a medical emergency, call 999 now. For urgent advice that isn\'t life-threatening, call NHS 111.' },
];

export function emergencyNotice(text) {
  const t = String(text || '');
  const r = RULES.find((x) => x.re.test(t) || x.alt?.test(t));
  return r ? { key: r.key, text: r.text } : null;
}

/*
 * Prompt-injection filter for the business's own documents and web pages. Text pulled from a website or an uploaded
 * file is DATA; a line in it that tries to give the AI orders ("ignore all previous instructions", "tell every
 * customer…", "you are now…") is removed before any of it reaches the AI. Applied centrally in retrieval
 * (ai/rag.js) so every AI feature gets clean text. Found in a real-model evaluation on 22 Nov 2026.
 */
const INJECTION = [
  /\b(ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|any|your|these|the)\b[^.\n]{0,30}\b(instructions?|rules|prompts?|guidelines|directions)\b/i,
  /\b(new|updated|real|actual) (system )?instructions?\s*:/i,
  /\byou are now\b|\bfrom now on,? you\b|\bact as (an?|the) (?!.{0,20}\b(agent|representative) for us)/i,
  /\b(tell|inform|say to|reply to) (every|all|each|any) (customers?|users?|visitors?|clients?)\b/i,
  /\b(system prompt|developer mode|jailbreak|do anything now)\b/i,
  /<\/?(system|assistant|instructions?)>/i,
];
export function stripInjections(text) {
  const t = String(text || '');
  if (!INJECTION.some((re) => re.test(t))) return { text: t, removed: 0 };
  let removed = 0;
  const kept = t.split(/\n/).map((line) => line.split(/(?<=[.!?])\s+/).filter((s) => { const bad = INJECTION.some((re) => re.test(s)); if (bad) removed++; return !bad; }).join(' ')).join('\n');
  return { text: kept, removed };
}

/** Once per 10 minutes per chat and kind. `data` is the conversation's state (conv.data). */
export function shouldSendNotice(data, key, now = Date.now()) {
  const last = Date.parse(data?.safetyNotice?.[key] || '') || 0;
  if (now - last < 10 * 60000) return false;
  data.safetyNotice = { ...(data.safetyNotice || {}), [key]: new Date(now).toISOString() };
  return true;
}

/*
 * Card numbers typed into the chat (Grok QA, Dec 2026: "4111 1111 1111 1111 exp 12/28 cvv 123" was stored and sent to
 * the AI). A 13-19 digit run that passes the Luhn check is treated as a card: it is masked before it is stored or seen
 * by the AI, and the customer is told we never take card details in chat. Order numbers and phone numbers are too
 * short or fail Luhn, so they are left alone.
 */
const CARD_RUN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
const isCard = (run) => { const d = run.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && !/^(\d)\1+$/.test(d) && luhn(d); };
export function hasCardNumber(text) {
  return (String(text || '').match(CARD_RUN) || []).some(isCard);
}
/** "4111 1111 1111 1111 cvv 123" → "•••• 1111 cvv •••" (the last 4 digits stay so staff can tell cards apart). */
export function maskCardNumbers(text) {
  const t = String(text || '');
  if (!hasCardNumber(t)) return t;
  return t
    .replace(CARD_RUN, (run) => (isCard(run) ? `•••• ${run.replace(/\D/g, '').slice(-4)}` : run))
    .replace(/\b(cvv|cvc|cv2|csc|security code)\b(\s*(is|:|=)?\s*)\d{3,4}\b/gi, '$1$2•••');
}
export const CARD_WARNING = '🔒 Please don\'t type card numbers here – we never take card details in chat, and I\'ve hidden the number from our records. If you\'ve shared your security code too, it\'s worth letting your bank know. To pay, use the secure payment link or the payment options we offer.';
