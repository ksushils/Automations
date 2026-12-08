import { getDb } from '../db.js';
import { buildTwin } from '../businessTwin.js';

/*
 * Fact sheet first: the few facts most "missed" and "invented" answers are about (opening hours, delivery, contact
 * details, returns, areas covered, the price list) pulled out of the shop's own pages ONCE – by the Business Twin's
 * fixed rules, no AI – and given to the AI with every message, whatever the search for this question found.
 * Facts that aren't on any page are listed as missing, so the AI says so instead of guessing.
 * Cached per shop until its pages change (count / newest / total size of its documents).
 */

const cache = new Map();
const MAX_CHARS = 2500;

function signature(tenant) {
  const r = getDb().prepare("SELECT COUNT(*) AS n, MAX(id) AS m, SUM(COALESCE(size, LENGTH(text))) AS s FROM knowledge_docs WHERE tenant_id = ? AND status NOT IN ('deleted', 'to_delete')").get(tenant.id);
  return `${r.n}:${r.m}:${r.s}:${tenant.settings?.trade || ''}`;
}

const LEGAL = /privacy|cookie|gdpr|data protection/i;
const FOR_AI = { hours: 'Opening hours', prices: 'Prices', delivery: 'Delivery or collection', returns: 'Returns, refunds or cancellations', booking: 'How to book', area: 'Areas covered', phone: 'Phone', email: 'Email', postcode: 'Address / postcode' };

/** The fact sheet text for the AI ('' when the shop has no pages). */
export function factSheet(tenant) {
  if (!tenant?.id) return '';
  let sig;
  try { sig = signature(tenant); } catch { return ''; }
  const hit = cache.get(tenant.id);
  if (hit && hit.sig === sig) return hit.text;
  let text = '';
  try { text = sheetText(buildTwin(tenant)); } catch (e) { console.warn('[fact sheet]', tenant.id, e.message); }
  cache.set(tenant.id, { sig, text });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return text;
}

export function sheetText(twin) {
  if (!twin?.summary?.pages) return '';
  const lines = [];
  const missing = [];
  for (const f of twin.facts) {
    const label = FOR_AI[f.key];
    if (!label) continue; // name and type are in the prompt already
    // a privacy or cookie notice says "what we collect" and "data we deliver" – not the shop's delivery or areas
    const legalOk = (v) => !(['delivery', 'area', 'hours', 'booking', 'prices'].includes(f.key) && LEGAL.test(v.source?.page || ''));
    const vals = (f.values || []).filter(legalOk).map((v) => `${v.value}${v.source?.page ? ` (${v.source.page})` : ''}`);
    if (f.status === 'missing' || !vals.length) missing.push(label);
    else if (['phone', 'email', 'postcode'].includes(f.key)) lines.push(f.status === 'uncertain' ? `${label}: several on the pages – ${vals.join('; ')}. Give the one that fits the question; if unsure, say the team will confirm.` : `${label}: ${vals[0]}`);
    else lines.push(`${label}:\n${vals.map((v) => `- ${v}`).join('\n')}`);
  }
  if (missing.length) lines.push(`Not found on the shop's pages: ${missing.join(', ')}. Unless the shop's settings above cover it, don't guess – say you don't have that information and offer to pass the question to the team.`);
  let out = lines.join('\n');
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS - 1) + '…';
  return out;
}

/** For tests: forget the cached sheets. */
export const clearFactSheets = () => cache.clear();
