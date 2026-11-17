import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeTenant, tenants } from './helpers.js';
import { createApp } from '../src/server.js';
import { config } from '../src/config.js';
import { DifyConsole } from '../src/dify/console.js';
import { listDocs, searchKnowledge } from '../src/knowledge.js';
import { getDb } from '../src/db.js';

const listen = (srv) => new Promise((r) => srv.listen(0, () => r(`http://127.0.0.1:${srv.address().port}`)));
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });

// ---- fake Dify: console API (apps, keys) + knowledge API (datasets, documents) ----
let S;
const reset = () => { S = { apps: {}, configs: {}, datasets: {}, docs: {}, keys: 0, datasetCreates: 0, deletedApps: [], deletedDatasets: [], failDeletes: false, calls: 0, tags: [], bindings: [], retrieves: [] }; };
reset();
const dify = http.createServer(async (req, res) => {
  const raw = await readBody(req);
  S.calls++;
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const send = (code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d ?? {})); };
  let m;
  if (p.startsWith('/console/api')) {
    if (req.headers.authorization !== 'Bearer ADMIN') return send(401, {});
    const c = p.slice(12);
    if (c === '/workspaces/current/default-model') return send(200, { data: u.searchParams.get('model_type') === 'llm' ? { model: 'gpt-4o-mini', provider: { provider: 'langgenius/openai/openai' } } : null });
    if (c === '/apps' && req.method === 'POST') { const id = 'app' + (Object.keys(S.apps).length + 1); S.apps[id] = JSON.parse(raw); return send(201, { id }); }
    if ((m = c.match(/^\/apps\/(\w+)$/))) {
      if (req.method === 'DELETE') { if (S.failDeletes) return send(500, { message: 'boom' }); delete S.apps[m[1]]; S.deletedApps.push(m[1]); res.writeHead(204); return res.end(); }
      if (req.method === 'PUT') { S.apps[m[1]] = { ...S.apps[m[1]], ...JSON.parse(raw) }; return send(200, { id: m[1] }); }
      return S.apps[m[1]] ? send(200, { id: m[1] }) : send(404, {});
    }
    if ((m = c.match(/^\/apps\/(\w+)\/model-config$/))) { S.configs[m[1]] = JSON.parse(raw); return send(200, { result: 'success' }); }
    if ((m = c.match(/^\/apps\/(\w+)\/api-keys$/))) return send(201, { token: `app-key-${m[1]}-${++S.keys}` });
    if (c === '/datasets/api-keys') return send(200, { token: 'dataset-KEY' });
    if (c === '/tags' && req.method === 'GET') return send(200, S.tags.filter((t) => t.type === u.searchParams.get('type')));
    if (c === '/tags' && req.method === 'POST') { const t = { id: 'tag' + (S.tags.length + 1), ...JSON.parse(raw) }; S.tags.push(t); return send(200, t); }
    if (c === '/tags/binding/create') { S.bindings.push(JSON.parse(raw)); return send(200, { result: 'success' }); }
    return send(404, { message: c });
  }
  if (req.headers.authorization !== 'Bearer dataset-KEY') return send(401, {});
  if (p === '/v1/datasets' && req.method === 'POST') { S.datasetCreates++; const id = 'ds' + S.datasetCreates; S.datasets[id] = JSON.parse(raw); return send(200, { id }); }
  if ((m = p.match(/^\/v1\/datasets\/(\w+)$/))) {
    if (req.method === 'DELETE') { delete S.datasets[m[1]]; S.deletedDatasets.push(m[1]); res.writeHead(204); return res.end(); }
    return S.datasets[m[1]] ? send(200, { id: m[1] }) : send(404, {});
  }
  if ((m = p.match(/^\/v1\/datasets\/(\w+)\/document\/create-by-text$/))) { const b = JSON.parse(raw); const id = 'doc' + (Object.keys(S.docs).length + 1); S.docs[id] = { ds: m[1], name: b.name, text: b.text }; return send(200, { document: { id } }); }
  if ((m = p.match(/^\/v1\/datasets\/(\w+)\/retrieve$/))) {
    const { query, retrieval_model } = JSON.parse(raw);
    S.retrieves.push({ ds: m[1], query, retrieval_model });
    const hits = Object.values(S.docs).filter((d) => d.ds === m[1] && query.split(/\W+/).some((w) => w.length > 4 && d.text.toLowerCase().includes(w.toLowerCase())));
    return send(200, { query: { content: query }, records: hits.slice(0, retrieval_model.top_k).map((d) => ({ segment: { content: d.text, document: { name: d.name } }, score: 0.9 })) });
  }
  if ((m = p.match(/^\/v1\/datasets\/(\w+)\/documents$/))) return send(200, { data: Object.entries(S.docs).filter(([, d]) => d.ds === m[1]).map(([id]) => ({ id, indexing_status: 'completed' })) });
  send(404, { message: p });
});

let base, app, prev;
before(async () => {
  const difyUrl = await listen(dify);
  prev = { ...config };
  Object.assign(config, { difyConsoleUrl: difyUrl, difyAdminApiKey: 'ADMIN', difyWorkspaceId: 'ws', difyLicensed: false });
  const client = Object.assign(new DifyConsole({ baseUrl: difyUrl, adminApiKey: 'ADMIN', workspaceId: 'ws' }), { injected: true });
  app = createApp({ internal: { client } }).listen(0);
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => { app.close(); dify.close(); Object.assign(config, prev); });
beforeEach(() => { reset(); config.difyLicensed = false; });

const SUPER = { Authorization: 'Bearer super-admin-test-key', 'Content-Type': 'application/json' };
const call = async (method, path, body, headers = SUPER) => {
  const r = await fetch(base + '/api/internal' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const pages = (n) => Array.from({ length: n }, (_, i) => ({ name: `Page ${i + 1}`, url: `https://acme-shop.co.uk/p${i + 1}`, text: `Page ${i + 1}. Acme Garden Shop delivers plants across the UK; returns are accepted within 30 days of delivery.` }));

test('requires the super-admin key', async () => {
  assert.equal((await call('GET', '/demo-tenants', null, {})).status, 401);
  assert.equal((await call('POST', '/demo-tenants', { name: 'x', docs: pages(1) }, { Authorization: 'Bearer wrong-key-wrong-key', 'Content-Type': 'application/json' })).status, 401);
});

test('with Dify allowed: many pages → exactly ONE dataset, synced, attached to one new app (no race)', async () => {
  const r = await call('POST', '/demo-tenants', { name: 'Acme Garden Shop', website: 'https://www.acme-shop.co.uk/home', ref: 'job-42', difyAllowed: true, docs: pages(12) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.engine, 'dify');
  assert.equal(r.body.docs.added, 12);
  await new Promise((x) => setTimeout(x, 300)); // give any stray background sync a chance to show up
  assert.equal(S.datasetCreates, 1, 'one dataset for the shop');
  assert.equal(Object.keys(S.docs).length, 12);
  assert.equal(Object.keys(S.apps).length, 1);
  const t = tenants.getTenant(r.body.tenantId);
  assert.equal(S.configs[r.body.ai.appId].dataset_configs.datasets.datasets[0].dataset.id, t.settings.dify.datasetId);
  assert.equal(r.body.ai.datasetId, t.settings.dify.datasetId);
  assert.equal(t.settings.demo.source, 'demo-engine');
  assert.equal(t.settings.demo.ref, 'job-42');
  assert.equal(t.settings.business.website, 'https://www.acme-shop.co.uk');
  assert.ok(listDocs(t.id).every((d) => d.status === 'ready'));
  assert.ok(!JSON.stringify(r.body).includes('app-key-'), 'the Dify app key never leaves WhatsApp Commerce');
});

test('without the Dify licence/flag: Direct AI, nothing sent to Dify, local knowledge search works', async () => {
  const r = await call('POST', '/demo-tenants', { name: 'Joe Plumbing', docs: [{ name: 'Delivery', text: 'We deliver to Leeds and Bradford. Same-day call-outs before noon.' }] });
  assert.equal(r.status, 201);
  assert.equal(r.body.engine, 'direct');
  assert.match(r.body.ai.reason, /DIFY_LICENSED/);
  assert.equal(S.calls, 0);
  assert.equal(searchKnowledge(r.body.tenantId, 'do you deliver to bradford')[0]?.doc, 'Delivery');
});

test('DIFY_LICENSED=true enables Dify without the per-call flag', async () => {
  config.difyLicensed = true;
  const r = await call('POST', '/demo-tenants', { name: 'Licensed Shop', docs: pages(2) });
  assert.equal(r.body.engine, 'dify');
});

test('validation: docs required; too-short docs are skipped and reported; all unusable → 400 and no shop left behind', async () => {
  assert.equal((await call('POST', '/demo-tenants', { name: 'x' })).status, 400);
  assert.equal((await call('POST', '/demo-tenants', { docs: pages(1) })).status, 400);
  assert.equal((await call('POST', '/demo-tenants', { name: 'x', website: 'not a url', docs: pages(1) })).status, 400);
  const before = getDb().prepare('SELECT COUNT(*) AS n FROM tenants').get().n;
  const bad = await call('POST', '/demo-tenants', { name: 'Empty', docs: [{ name: 'a', text: 'short' }] });
  assert.equal(bad.status, 400);
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM tenants').get().n, before);
  const mixed = await call('POST', '/demo-tenants', { name: 'Mixed', docs: [{ name: 'a', text: 'short' }, ...pages(1)] });
  assert.equal(mixed.status, 201);
  assert.deepEqual([mixed.body.docs.added, mixed.body.docs.skipped.length], [1, 1]);
});

test('delete removes the Dify app and dataset, then every local row', async () => {
  const { body } = await call('POST', '/demo-tenants', { name: 'Gone Soon', difyAllowed: true, docs: pages(3) });
  const id = body.tenantId;
  const ds = tenants.getTenant(id).settings.dify.datasetId;
  const r = await call('DELETE', `/demo-tenants/${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.dify, { apps: 1, dataset: true, errors: [] });
  assert.deepEqual(S.deletedApps, [body.ai.appId]);
  assert.deepEqual(S.deletedDatasets, [ds]);
  assert.ok(!tenants.getTenant(id));
  for (const table of ['knowledge_docs', 'knowledge_chunks']) assert.equal(getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(id).n, 0, table);
  assert.equal((await call('DELETE', `/demo-tenants/${id}`)).status, 404);
});

test('delete keeps the shop when Dify clean-up fails, so it can be retried', async () => {
  const { body } = await call('POST', '/demo-tenants', { name: 'Sticky', difyAllowed: true, docs: pages(1) });
  S.failDeletes = true;
  const r = await call('DELETE', `/demo-tenants/${body.tenantId}`);
  assert.equal(r.status, 502);
  assert.equal(r.body.deleted, false);
  assert.ok(tenants.getTenant(body.tenantId));
  S.failDeletes = false;
  assert.equal((await call('DELETE', `/demo-tenants/${body.tenantId}`)).status, 200);
});

test('delete refuses real (non-demo) shops; list shows only demo shops', async () => {
  const real = makeTenant();
  const r = await call('DELETE', `/demo-tenants/${real.id}`);
  assert.equal(r.status, 409);
  assert.ok(tenants.getTenant(real.id));
  await call('POST', '/demo-tenants', { name: 'Listed', ref: 'job-7', docs: pages(1) });
  const list = (await call('GET', '/demo-tenants')).body.tenants;
  assert.ok(list.some((t) => t.ref === 'job-7'));
  assert.ok(!list.some((t) => t.id === real.id));
});

test('delete on a live shop leaves it completely untouched: tenant, messages, knowledge docs, Dify app and dataset', async () => {
  const { addTextDoc } = await import('../src/knowledge.js');
  // A live shop with its own Dify app + dataset, a conversation and a knowledge base – like rc-shopper-vger.
  const live = makeTenant({ business: { name: 'RC Shopper', website: 'https://rcshopper.com' }, dify: { managed: true, appId: 'liveApp', datasetId: 'liveDs' } });
  // ...and an instant demo (settings.demo, but not demo-engine's) is not demo-engine's to delete either.
  const instant = makeTenant({ demo: { expiresAt: new Date(Date.now() + 3600e3).toISOString(), url: 'https://rcshopper.com' } });
  for (const t of [live, instant]) {
    addTextDoc(t.id, { name: 'Shipping', text: 'We ship RC cars across the UK, next-day delivery before 2pm.', source: 'url', url: 'https://rcshopper.com/shipping' });
    getDb().prepare("INSERT INTO messages (tenant_id, wa_id, direction, type, body) VALUES (?, '447700900111', 'in', 'text', 'is the buggy in stock?')").run(t.id);
  }
  const count = (table, id) => getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(id).n;
  const snapshot = (id) => ({ tenant: JSON.stringify(tenants.getTenant(id)), messages: count('messages', id), docs: count('knowledge_docs', id), chunks: count('knowledge_chunks', id) });
  const before = { live: snapshot(live.id), instant: snapshot(instant.id) };
  assert.ok(before.live.docs > 0 && before.live.messages > 0 && before.live.chunks > 0);

  for (const t of [live, instant]) {
    const r = await call('DELETE', `/demo-tenants/${t.id}`);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /not created by demo-engine/);
  }
  assert.deepEqual({ live: snapshot(live.id), instant: snapshot(instant.id) }, before);
  assert.equal(S.calls, 0, 'no Dify call at all – the live app and dataset were not deleted');
  assert.deepEqual([S.deletedApps, S.deletedDatasets], [[], []]);
  assert.equal(searchKnowledge(live.id, 'do you ship next-day delivery')[0]?.doc, 'Shipping', 'search index still answers');
  assert.equal((await call('DELETE', '/demo-tenants/no-such-shop')).status, 404);
});

test('internal calls are audited', async () => {
  await call('POST', '/demo-tenants', { name: 'Audited', ref: 'job-9', docs: pages(1) });
  const row = getDb().prepare("SELECT * FROM audit_log WHERE actor = 'demo-engine' ORDER BY id DESC LIMIT 1").get();
  assert.equal(row.action, 'POST /internal/demo-tenants');
  assert.equal(row.status, 201);
  assert.match(row.detail, /"docs":1/);
});

// ---------------------------------------------------------------- demo-engine provisioning extras

test('custom system prompt replaces the shop prompt; app renamed and tagged "demo" + job id', async () => {
  const prompt = 'Answer only from the provided content. This is a demo built by Example Ltd.';
  const r = await call('POST', '/demo-tenants', { name: 'Acme', ref: 'job-77', difyAllowed: true, systemPrompt: prompt, tags: ['demo', 'job-77'], docs: pages(2) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const appId = r.body.ai.appId;
  assert.equal(S.configs[appId].pre_prompt, prompt);
  assert.equal(S.configs[appId].dataset_configs.datasets.datasets[0].dataset.id, r.body.ai.datasetId, 'dataset still attached');
  assert.equal(S.apps[appId].name, 'Demo · job-77 · Acme');
  assert.deepEqual(S.tags.map((t) => [t.name, t.type]).sort(), [['demo', 'app'], ['demo', 'knowledge'], ['job-77', 'app'], ['job-77', 'knowledge']]);
  assert.deepEqual(S.bindings.map((b) => [b.type, b.target_id]).sort(), [['app', appId], ['knowledge', r.body.ai.datasetId]]);
  assert.deepEqual(r.body.ai.tagged.errors, []);
});

test('status endpoint reports indexing progress (Dify and Direct shops)', async () => {
  const d = await call('POST', '/demo-tenants', { name: 'Indexed', difyAllowed: true, docs: pages(3) });
  const s = await call('GET', `/demo-tenants/${d.body.tenantId}/status`);
  assert.equal(s.status, 200);
  assert.deepEqual([s.body.engine, s.body.ready, s.body.total, s.body.done, s.body.failed], ['dify', true, 3, 3, 0]);
  const direct = await call('POST', '/demo-tenants', { name: 'Local', docs: pages(2) });
  let st;
  for (let i = 0; i < 30; i++) { st = (await call('GET', `/demo-tenants/${direct.body.tenantId}/status`)).body; if (st.ready) break; await new Promise((x) => setTimeout(x, 50)); }
  assert.deepEqual([st.engine, st.ready, st.done], ['direct', true, 2]);
  assert.equal((await call('GET', `/demo-tenants/${makeTenant().id}/status`)).status, 403);
});

test('retrieve endpoint returns passages from the Dify dataset, or the local index for Direct shops', async () => {
  const d = await call('POST', '/demo-tenants', { name: 'Retrieve', difyAllowed: true, docs: [{ name: 'Returns', text: 'Returns are accepted within 30 days of delivery for unused items.' }, { name: 'Hours', text: 'We open Monday to Saturday, nine until five o’clock.' }] });
  const r = await call('POST', `/demo-tenants/${d.body.tenantId}/retrieve`, { query: 'can I make returns?', topK: 3 });
  assert.equal(r.status, 200);
  assert.equal(r.body.via, 'dify');
  assert.equal(r.body.chunks[0].source, 'Returns');
  assert.equal(S.retrieves[0].retrieval_model.top_k, 3);
  const direct = await call('POST', '/demo-tenants', { name: 'LocalRetrieve', docs: [{ name: 'Returns', text: 'Returns are accepted within 30 days of delivery for unused items.' }] });
  for (let i = 0; i < 30 && !(await call('GET', `/demo-tenants/${direct.body.tenantId}/status`)).body.ready; i++) await new Promise((x) => setTimeout(x, 50));
  const lr = await call('POST', `/demo-tenants/${direct.body.tenantId}/retrieve`, { query: 'returns within 30 days' });
  assert.equal(lr.body.via, 'local');
  assert.match(lr.body.chunks[0].text, /30 days/);
  assert.equal((await call('POST', `/demo-tenants/${direct.body.tenantId}/retrieve`, {})).status, 400);
});

test('inbound forward: demo number messages go to the external service (signed), not the shop bot; failures are retried', async () => {
  const { processWebhookBody } = await import('../src/whatsapp/webhook.js');
  const crypto = await import('node:crypto');
  const got = [];
  let fail = false;
  const sink = http.createServer(async (req, res) => { const raw = await readBody(req); got.push({ raw: raw.toString(), sig: req.headers['x-signature'] }); res.writeHead(fail ? 500 : 202); res.end(); });
  const sinkUrl = await listen(sink);
  const sender = makeTenant();
  const secret = 'forward-secret-forward-secret-0123456789';
  assert.equal((await call('PUT', `/inbound-forward/${sender.id}`, { url: `${sinkUrl}/hooks/wa-inbound`, secret: 'short' })).status, 400);
  assert.equal((await call('PUT', `/inbound-forward/${sender.id}`, { url: `${sinkUrl}/hooks/wa-inbound`, secret })).status, 200);
  const t = tenants.getTenant(sender.id);
  const msg = (id, text) => ({ entry: [{ changes: [{ field: 'messages', value: { contacts: [{ wa_id: '447700900123', profile: { name: 'Jo' } }], messages: [{ from: '447700900123', id, timestamp: '1700000000', type: 'text', text: { body: text } }] } }] }] });
  await processWebhookBody(msg('wamid.F1', 'do you deliver?'), { tenantOverride: t });
  assert.equal(got.length, 1);
  const body = JSON.parse(got[0].raw);
  assert.deepEqual([body.from, body.text, body.messageId, body.tenantId], ['447700900123', 'do you deliver?', 'wamid.F1', sender.id]);
  assert.equal(got[0].sig, 'sha256=' + crypto.createHmac('sha256', secret).update(got[0].raw).digest('hex'));
  const outbound = getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND direction = 'out'").get(sender.id).n;
  assert.equal(outbound, 0, 'the shop bot did not answer');
  assert.equal(getDb().prepare("SELECT processed FROM messages WHERE wa_message_id = 'wamid.F1'").get().processed, 1);
  fail = true;
  await processWebhookBody(msg('wamid.F2', 'hello?'), { tenantOverride: t });
  assert.equal(getDb().prepare("SELECT processed FROM messages WHERE wa_message_id = 'wamid.F2'").get().processed, 0, 'left for recoverUnprocessed()');
  assert.deepEqual((await call('PUT', `/inbound-forward/${sender.id}`, { url: null })).body, { ok: true, enabled: false });
  sink.close();
});

test('docs: refresh replaces website pages but keeps Q&A entries; Dify synced once; convert renames and re-prompts', async () => {
  const r = await call('POST', '/demo-tenants', { name: 'Acme Garden Shop', ref: 'job-7', difyAllowed: true, docs: pages(3) });
  const id = r.body.tenantId;
  const qa = await call('POST', `/demo-tenants/${id}/docs`, { docs: [{ name: 'Q&A: Do you deliver to Jersey?', text: 'Q: Do you deliver to Jersey?\nA: Yes, Channel Islands delivery costs £12.' }] });
  assert.equal(qa.status, 200, JSON.stringify(qa.body));
  assert.equal(qa.body.added, 1);
  const refresh = await call('POST', `/demo-tenants/${id}/docs`, { replace: true, docs: pages(2).map((p) => ({ ...p, text: `${p.text} Updated this week.` })) });
  assert.deepEqual([refresh.body.added, refresh.body.removed], [2, 3]);
  const live = listDocs(id).map((d) => d.name).sort();
  assert.deepEqual(live, ['Page 1', 'Page 2', 'Q&A: Do you deliver to Jersey?']);
  assert.equal(S.datasetCreates, 1, 'same dataset');
  assert.equal((await call('POST', `/demo-tenants/${id}/docs`, { docs: [] })).status, 400);

  const conv = await call('POST', `/demo-tenants/${id}/convert`, { name: 'Acme Garden Shop', systemPrompt: 'LIVE PROMPT', clientRef: 'client-1' });
  assert.deepEqual([conv.body.converted, conv.body.renamed, conv.body.prompt], [true, true, true]);
  const appId = r.body.ai.appId;
  assert.equal(S.apps[appId].name, 'Client · Acme Garden Shop');
  assert.equal(S.configs[appId].pre_prompt, 'LIVE PROMPT');
  const t = tenants.getTenant(id);
  assert.equal(t.settings.demo.converted, true);
  assert.equal(t.settings.demo.source, 'demo-engine', 'still managed (and deletable) by demo-engine');
  assert.equal((await call('POST', '/demo-tenants/nope/convert', {})).status, 404);
});
