import { config } from './config.js';
import { getDb } from './db.js';
import { createTenant, getTenant, updateTenantSettings, deleteTenant } from './tenants.js';
import { addTextDoc, removeDoc, syncKnowledge, datasetKey } from './knowledge.js';
import { provisionDifyBot, consoleConfigured, buildModelConfig } from './dify/provision.js';
import { DifyConsole } from './dify/console.js';
import { removeDocIndex, retrieve as localRetrieve } from './ai/rag.js';

/*
 * Short-lived demo shops for demo-engine (see demo-engine's REUSE.md).
 *
 * Why a dedicated flow instead of the public tenant endpoints:
 *  - POST /knowledge/text fires knowledgeChanged() in the background for every document, so adding pages quickly
 *    can race two ensureDataset() calls into creating two Dify datasets. Here documents are inserted first and the
 *    Dify sync + bot provisioning run once, in order.
 *  - DELETE /tenants/:id leaves the Dify app and dataset behind. deleteDemoTenant removes them too.
 *
 * Dify is only used when the operator may run it multi-tenant (DIFY_LICENSED=true) or the caller explicitly sets
 * difyAllowed – the same gate as POST /api/tenants. Otherwise the demo shop answers with the built-in Direct AI and
 * the local knowledge index, which needs no Dify at all.
 */

export const MAX_DEMO_DOCS = 60;

function err(status, message) {
  return Object.assign(new Error(message), { status });
}

export function validateDemoInput(body) {
  const b = body || {};
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw err(400, 'name required');
  let website = null;
  if (b.website) {
    try { website = new URL(String(b.website)).origin; } catch { throw err(400, 'website must be an absolute http(s) URL'); }
    if (!/^https?:/.test(website)) throw err(400, 'website must be an absolute http(s) URL');
  }
  if (!Array.isArray(b.docs) || !b.docs.length) throw err(400, 'docs must be a non-empty array of { name, text }');
  if (b.docs.length > MAX_DEMO_DOCS) throw err(400, `at most ${MAX_DEMO_DOCS} docs`);
  const docs = b.docs.map((d, i) => ({ name: String(d?.name || `Page ${i + 1}`).slice(0, 120), text: String(d?.text || ''), url: d?.url ? String(d.url).slice(0, 2000) : null }));
  const mode = b.mode === 'agent' ? 'agent' : 'assist';
  const systemPrompt = b.systemPrompt ? String(b.systemPrompt).slice(0, 12000) : null;
  const tags = (Array.isArray(b.tags) ? b.tags : []).map((t) => String(t).trim().slice(0, 40)).filter(Boolean).slice(0, 5);
  return { name, website, docs, mode, systemPrompt, tags, ref: b.ref ? String(b.ref).slice(0, 80) : null, about: b.about ? String(b.about).slice(0, 1000) : null, difyAllowed: b.difyAllowed === true };
}

/**
 * Create a demo shop with its knowledge base and (when allowed) its Dify app.
 * Returns { tenantId, engine: 'dify' | 'direct', docs: { added, skipped }, ai }.
 */
export async function createDemoTenant(body, { client } = {}) {
  const input = validateDemoInput(body);
  const { tenant } = createTenant({ name: input.name, plan: 'pro' });
  updateTenantSettings(tenant.id, {
    business: { name: input.name, ...(input.website ? { website: input.website } : {}) },
    ...(input.about ? { ai: { about: input.about } } : {}),
    demo: { source: 'demo-engine', ref: input.ref, createdAt: new Date().toISOString() },
  });

  const added = [];
  const skipped = [];
  for (const d of input.docs) {
    try {
      // addTextDoc only updates the local search index; nothing is pushed to Dify yet
      addTextDoc(tenant.id, { name: d.name, text: d.url ? `Source: ${d.url}\n\n${d.text}` : d.text, source: d.url ? 'url' : 'text', url: d.url });
      added.push(d.name);
    } catch (e) {
      skipped.push({ name: d.name, reason: e.message });
    }
  }
  if (!added.length) {
    deleteDemoTenantLocal(tenant.id);
    throw err(400, `No usable documents: ${skipped.map((s) => s.reason).join('; ')}`);
  }

  const wantDify = config.difyLicensed || input.difyAllowed;
  let ai = { engine: 'direct', reason: wantDify ? 'Dify console access is not configured on the server' : 'Dify not allowed for demo shops (set DIFY_LICENSED=true or pass difyAllowed)' };
  if (wantDify && (consoleConfigured() || client?.injected)) {
    if (input.difyAllowed) updateTenantSettings(tenant.id, { difyAllowed: true });
    const c = client || new DifyConsole();
    try {
      const kb = await syncKnowledge(tenant.id, { client: c }); // one dataset, created once
      const bot = await provisionDifyBot(tenant.id, { client: c, mode: input.mode }); // attaches that dataset
      const label = ['Demo', input.ref, input.name].filter(Boolean).join(' · ').slice(0, 80);
      await c.updateApp(bot.appId, { name: label, description: `Demo assistant${input.ref ? ` (${input.ref})` : ''} for ${input.website || input.name}, created by demo-engine. Deleted when the demo expires.` });
      if (input.systemPrompt) {
        // The caller's prompt replaces the shop-assistant prompt; model, inputs and dataset stay as provisioned.
        await c.saveModelConfig(bot.appId, { ...buildModelConfig(getTenant(tenant.id), bot.model, { datasetId: bot.datasetId }), pre_prompt: input.systemPrompt });
      }
      const tagged = input.tags.length ? await applyDifyTags(c, input.tags, { appId: bot.appId, datasetId: bot.datasetId }) : null;
      ai = { engine: 'dify', appId: bot.appId, datasetId: bot.datasetId, mode: bot.mode, model: bot.model, synced: kb.synced, failed: kb.failed, label, tagged };
    } catch (e) {
      // keep the shop on Direct AI rather than failing the whole demo; the caller sees why
      ai = { engine: 'direct', reason: `Dify setup failed: ${e.message}` };
    }
  }
  return { tenantId: tenant.id, engine: ai.engine, docs: { added: added.length, skipped }, ai };
}

/**
 * Only shops that demo-engine created (createDemoTenant stamps settings.demo.source = 'demo-engine') may be
 * deleted through the internal API. Anything else – a live shop, an instant demo, an unknown id that happens to
 * exist – is refused with 409 before a single Dify call or DELETE statement runs.
 */
function assertDeletableDemo(tenantId) {
  const t = getTenant(tenantId);
  if (!t) throw err(404, 'tenant not found');
  if (t.settings?.demo?.source !== 'demo-engine') throw err(409, `${tenantId} was not created by demo-engine – refusing to delete it`);
  return t;
}

/** Local rows only (used on failure paths and after the Dify clean-up). */
function deleteDemoTenantLocal(tenantId) {
  assertDeletableDemo(tenantId); // checked again here: the raw DELETEs below must never touch a real shop
  const d = getDb();
  for (const { id } of d.prepare('SELECT id FROM knowledge_docs WHERE tenant_id = ?').all(tenantId)) removeDocIndex(id);
  for (const table of ['knowledge_docs', 'knowledge_chunks', 'consents', 'flows', 'scheduled', 'campaigns', 'message_status', 'store_events', 'staff']) d.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId);
  d.prepare('DELETE FROM kv WHERE key = ?').run(`tpl:${tenantId}`);
  deleteTenant(tenantId);
}

/**
 * Delete a demo shop: its Dify apps and dataset first, then every local row.
 * Refuses (409) tenants that were not created by createDemoTenant, so a wrong id can never remove a real shop;
 * the check runs first, before any Dify clean-up or local DELETE.
 * Returns { deleted: true, dify: { apps, dataset, errors } }.
 */
export async function deleteDemoTenant(tenantId, { client } = {}) {
  const t = assertDeletableDemo(tenantId);
  const D = t.settings.dify || {};
  const out = { apps: 0, dataset: false, errors: [] };
  const appIds = [...new Set([...Object.values(D.appIds || {}), D.appId].filter(Boolean))];
  if ((appIds.length || D.datasetId) && (consoleConfigured() || client?.injected)) {
    const c = client || new DifyConsole();
    for (const id of appIds) {
      try { await c.deleteApp(id); out.apps++; } catch (e) { if (e.status === 404) out.apps++; else out.errors.push(`app ${id}: ${e.message}`); }
    }
    if (D.datasetId) {
      try {
        const key = await datasetKey(c);
        const res = await fetch(`${config.difyConsoleUrl}/v1/datasets/${encodeURIComponent(D.datasetId)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000) });
        if (res.ok || res.status === 404) out.dataset = true;
        else out.errors.push(`dataset ${D.datasetId}: HTTP ${res.status}`);
      } catch (e) { out.errors.push(`dataset ${D.datasetId}: ${e.message}`); }
    }
  }
  // Keep the shop (and its Dify ids) when Dify clean-up failed, so a retry can finish the job.
  if (out.errors.length) return { deleted: false, dify: out };
  deleteDemoTenantLocal(tenantId);
  return { deleted: true, dify: out };
}

/** Best-effort Dify tags on the app (type "app") and dataset (type "knowledge"); never fails provisioning. */
async function applyDifyTags(c, names, { appId, datasetId }) {
  const out = { app: [], knowledge: [], errors: [] };
  for (const [type, target] of [['app', appId], ['knowledge', datasetId]]) {
    if (!target) continue;
    try {
      const existing = await c.request('GET', `/tags?type=${type}`);
      const list = Array.isArray(existing) ? existing : existing.data || [];
      const ids = [];
      for (const name of names) {
        let t = list.find((x) => x.name === name);
        if (!t) t = await c.request('POST', '/tags', { name, type });
        if (t?.id) ids.push(t.id);
      }
      if (ids.length) await c.request('POST', '/tags/binding/create', { tag_ids: ids, target_id: target, type });
      out[type] = names;
    } catch (e) { out.errors.push(`${type}: ${e.message}`); }
  }
  return out;
}

const demoOr404 = (tenantId) => {
  const t = getTenant(tenantId);
  if (!t) throw err(404, 'tenant not found');
  if (t.settings.demo?.source !== 'demo-engine') throw err(403, 'not a demo tenant');
  return t;
};

/**
 * Indexing progress for polling. Dify shops: refreshes document status from Dify (pushes anything still pending).
 * Direct shops: a document is ready once the local search index has chunks for it.
 * Returns { engine, ready, total, done, failed, docs: [{ name, status, error }] }.
 */
export async function demoKnowledgeStatus(tenantId, { client } = {}) {
  const t = demoOr404(tenantId);
  const dify = !!(t.settings.dify?.managed && t.settings.dify?.datasetId);
  if (dify && (consoleConfigured() || client?.injected)) await syncKnowledge(tenantId, { client: client || new DifyConsole() }).catch((e) => console.warn('[demo status]', e.message));
  const d = getDb();
  const docs = d.prepare("SELECT id, name, status, error FROM knowledge_docs WHERE tenant_id = ? AND status != 'deleted' ORDER BY id").all(tenantId).map((r) => {
    if (dify) return { name: r.name, status: r.status === 'ready' ? 'ready' : r.status === 'error' ? 'error' : 'indexing', error: r.error || null };
    const chunks = d.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE doc_id = ?').get(r.id).n;
    return { name: r.name, status: chunks ? 'ready' : 'indexing', error: null };
  });
  const done = docs.filter((x) => x.status === 'ready').length;
  const failed = docs.filter((x) => x.status === 'error').length;
  return { engine: dify ? 'dify' : 'direct', ready: docs.length > 0 && done + failed === docs.length, total: docs.length, done, failed, docs };
}

/**
 * Retrieve the passages that best match a question, from the shop's Dify dataset (or the local index for
 * Direct shops, or when Dify retrieval fails). The dataset key never leaves this service.
 * Returns { via: 'dify' | 'local', chunks: [{ text, source, url, score }] }.
 */
export async function demoRetrieve(tenantId, query, { topK = 5, client } = {}) {
  const t = demoOr404(tenantId);
  const q = String(query || '').trim().slice(0, 1000);
  if (!q) throw err(400, 'query required');
  const k = Math.max(1, Math.min(10, Number(topK) || 5));
  const D = t.settings.dify || {};
  if (D.managed && D.datasetId) {
    try {
      const key = await datasetKey(client || new DifyConsole());
      const res = await fetch(`${config.difyConsoleUrl}/v1/datasets/${encodeURIComponent(D.datasetId)}/retrieve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, retrieval_model: { search_method: D.datasetTechnique === 'high_quality' ? 'hybrid_search' : 'keyword_search', reranking_enable: false, top_k: k, score_threshold_enabled: false } }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Dify retrieve ${res.status}: ${data.message || ''}`);
      const chunks = (data.records || []).map((r) => ({ text: String(r.segment?.content || ''), source: r.segment?.document?.name || null, url: null, score: r.score ?? null })).filter((c) => c.text);
      return { via: 'dify', chunks };
    } catch (e) {
      console.warn('[demo retrieve] falling back to local index:', e.message);
    }
  }
  const rows = await localRetrieve(tenantId, q, { k });
  return { via: 'local', chunks: rows.map((r) => ({ text: r.text, source: r.doc, url: r.url || null, score: null })) };
}

/**
 * Route a tenant's inbound WhatsApp messages to an external service instead of the shop bot (used for the
 * operator's demo number). { url, secret } enables it; { url: null } turns it off.
 */
export function setInboundForward(tenantId, body) {
  if (!getTenant(tenantId)) throw err(404, 'tenant not found');
  if (body?.url === null || body?.url === '') {
    updateTenantSettings(tenantId, { inboundForward: { url: null, secret: null } });
    return { enabled: false };
  }
  let url;
  try { url = new URL(String(body?.url)); } catch { throw err(400, 'url must be an absolute http(s) URL'); }
  if (!/^https?:$/.test(url.protocol)) throw err(400, 'url must be an absolute http(s) URL');
  const secret = String(body?.secret || '');
  if (secret.length < 32) throw err(400, 'secret must be at least 32 characters');
  updateTenantSettings(tenantId, { inboundForward: { url: url.toString(), secret } });
  return { enabled: true, url: url.toString() };
}

export const MAX_UPDATE_DOCS = 300;

/**
 * Add documents to a demo-engine shop, or refresh its website pages (demo-engine's weekly re-crawl and the
 * owner's corrections). replace: true removes the existing website pages (source "url") first; Q&A entries and
 * other text documents stay. Dify shops are synced once at the end (no race).
 * Returns { added, removed, skipped, synced }.
 */
export async function updateDemoDocs(tenantId, body, { client } = {}) {
  demoOr404(tenantId);
  const b = body || {};
  if (!Array.isArray(b.docs) || !b.docs.length) throw err(400, 'docs must be a non-empty array of { name, text, url? }');
  if (b.docs.length > MAX_UPDATE_DOCS) throw err(400, `at most ${MAX_UPDATE_DOCS} docs`);
  const docs = b.docs.map((d, i) => ({ name: String(d?.name || `Document ${i + 1}`).slice(0, 120), text: String(d?.text || ''), url: d?.url ? String(d.url).slice(0, 2000) : null }));
  const d = getDb();
  let removed = 0;
  if (b.replace === true) {
    for (const { id } of d.prepare("SELECT id FROM knowledge_docs WHERE tenant_id = ? AND source = 'url' AND status NOT IN ('deleted', 'to_delete')").all(tenantId)) if (removeDoc(tenantId, id)) removed++;
  }
  const added = [];
  const skipped = [];
  for (const doc of docs) {
    try {
      addTextDoc(tenantId, { name: doc.name, text: doc.url ? `Source: ${doc.url}\n\n${doc.text}` : doc.text, source: doc.url ? 'url' : 'text', url: doc.url });
      added.push(doc.name);
    } catch (e) { skipped.push({ name: doc.name, reason: e.message }); }
  }
  const t = getTenant(tenantId);
  let synced = null;
  if (t.settings.dify?.managed && (consoleConfigured() || client?.injected)) {
    try { synced = (await syncKnowledge(tenantId, { client: client || new DifyConsole() })).synced ?? 0; } catch (e) { synced = `failed: ${e.message}`; }
  }
  return { added: added.length, removed, skipped, synced };
}

/**
 * A demo shop becomes a paying client's shop: it stays under demo-engine's management (and can still be deleted
 * through these endpoints), but is marked converted, renamed, and gets the live assistant prompt.
 */
export async function convertDemoTenant(tenantId, body, { client } = {}) {
  const t = demoOr404(tenantId);
  const name = String(body?.name || t.name).trim().slice(0, 80);
  updateTenantSettings(tenantId, { demo: { ...t.settings.demo, converted: true, convertedAt: new Date().toISOString(), clientRef: body?.clientRef ? String(body.clientRef).slice(0, 80) : null } });
  const D = t.settings.dify || {};
  const appId = D.appId || Object.values(D.appIds || {})[0];
  const out = { converted: true, renamed: false, prompt: false };
  if (appId && (consoleConfigured() || client?.injected)) {
    const c = client || new DifyConsole();
    try {
      await c.updateApp(appId, { name: `Client · ${name}`.slice(0, 80), description: `Live assistant for ${t.settings.business?.website || name}, managed by demo-engine.` });
      out.renamed = true;
      if (body?.systemPrompt) {
        await c.saveModelConfig(appId, { ...buildModelConfig(getTenant(tenantId), D.model, { datasetId: D.datasetId }), pre_prompt: String(body.systemPrompt).slice(0, 12000) });
        out.prompt = true;
      }
    } catch (e) { out.error = e.message; }
  }
  return out;
}

export const listDemoTenants = () => getDb().prepare('SELECT id FROM tenants').all().map((r) => getTenant(r.id)).filter((t) => t.settings.demo?.source === 'demo-engine').map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt, ref: t.settings.demo.ref || null, engine: t.settings.dify?.managed ? 'dify' : 'direct' }));

export const PREVIEW_MAX_MESSAGE = 500;
export const PREVIEW_MAX_HISTORY = 6;
export const PREVIEW_PER_HOUR = 30;

/**
 * Validate a preview-chat request. Throws 400 on anything malformed (nothing is truncated silently except history
 * text, which the engine caps at 600 characters a turn like the normal chat history).
 */
export function validatePreviewChat(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.message !== 'string' || !b.message.trim()) throw err(400, 'message must be a non-empty string');
  if (b.message.length > PREVIEW_MAX_MESSAGE) throw err(400, `message must be at most ${PREVIEW_MAX_MESSAGE} characters`);
  let history = [];
  if (b.history !== undefined && b.history !== null) {
    if (!Array.isArray(b.history)) throw err(400, 'history must be an array of { role, text }');
    if (b.history.length > PREVIEW_MAX_HISTORY) throw err(400, `history must have at most ${PREVIEW_MAX_HISTORY} turns`);
    history = b.history.map((h) => {
      if (!h || typeof h !== 'object' || !['user', 'assistant'].includes(h.role) || typeof h.text !== 'string' || !h.text.trim()) throw err(400, "each history turn must be { role: 'user'|'assistant', text: string }");
      return { role: h.role, text: h.text.trim().slice(0, 600) };
    });
  }
  let sector = null;
  if (b.sector !== undefined && b.sector !== null) {
    const s = b.sector;
    if (typeof s !== 'object' || Array.isArray(s)) throw err(400, 'sector must be { name, complianceNotes: string[] }');
    if (s.name !== undefined && typeof s.name !== 'string') throw err(400, 'sector.name must be a string');
    const notes = s.complianceNotes === undefined ? [] : s.complianceNotes;
    if (!Array.isArray(notes) || notes.length > 12 || notes.some((n) => typeof n !== 'string' || n.length > 400)) throw err(400, 'sector.complianceNotes must be an array of at most 12 strings (400 characters each)');
    sector = { name: String(s.name || '').trim().slice(0, 80), notes: notes.map((n) => n.trim()).filter(Boolean) };
  }
  return { message: b.message.trim(), history, sector };
}

/**
 * Preview chat for demo-engine's site: one answer from this shop's own assistant (src/bot/engine.js previewReply).
 * Unknown tenants and shops demo-engine didn't create → 404. Never sends anything on WhatsApp.
 * Returns { reply, sources, handover }.
 */
export async function demoChat(tenantId, body) {
  const t = getTenant(tenantId);
  if (!t || !t.active || t.settings?.demo?.source !== 'demo-engine') throw err(404, 'demo tenant not found');
  const input = validatePreviewChat(body);
  const { previewReply } = await import('./bot/engine.js');
  const out = await previewReply(t, { message: input.message, history: input.history, operatorRules: input.sector ? { sector: input.sector.name, notes: input.sector.notes } : null });
  return { reply: out.reply, sources: out.sources, handover: out.handover };
}
