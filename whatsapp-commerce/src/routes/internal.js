import express from 'express';
import { config } from '../config.js';
import { safeEqual } from '../crypto.js';
import { audit } from '../privacy.js';
import { rateLimit } from './web.js';
import { createDemoTenant, deleteDemoTenant, listDemoTenants, demoKnowledgeStatus, demoRetrieve, setInboundForward, updateDemoDocs, convertDemoTenant, demoChat, PREVIEW_PER_HOUR } from '../demoTenants.js';

/*
 * Server-to-server endpoints for demo-engine. Same credential as the rest of the super-admin API
 * (Authorization: Bearer <SUPER_ADMIN_KEY>); every call is written to the audit log.
 *
 *   POST   /api/internal/demo-tenants      { name, website?, about?, ref?, mode?, difyAllowed?, docs: [{ name, text, url? }] }
 *   GET    /api/internal/demo-tenants
 *   DELETE /api/internal/demo-tenants/:id      only shops demo-engine created (settings.demo.source); others → 409
 *   GET    /api/internal/demo-tenants/:id/status     indexing progress (poll until ready)
 *   POST   /api/internal/demo-tenants/:id/retrieve   { query, topK? } → passages from the shop's knowledge base
 *   POST   /api/internal/demo-tenants/:id/docs      { docs, replace? } add documents / refresh website pages (Q&A kept)
 *   POST   /api/internal/demo-tenants/:id/convert   { name?, systemPrompt?, clientRef? } demo → paying client's shop
 *   POST   /api/internal/demo-tenants/:id/chat      { message, history?, sector? } → { reply, sources, handover }
 *          preview chat for demo-engine's site: the shop's own assistant answers; nothing is sent on WhatsApp;
 *          30 an hour per shop
 *   PUT    /api/internal/inbound-forward/:id         { url, secret } | { url: null } – forward a tenant's inbound WhatsApp
 *
 * Chat and template sends keep using the existing /api/tenants/:id/simulate and /api/tenants/:id/messages routes.
 */
const bearer = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
const isSuper = (req) => [config.superAdminKey, ...(config.superAdminKeysExtra || [])].filter((k) => k && k.length >= 16).some((k) => safeEqual(bearer(req), k));

export function internalRouter({ client } = {}) {
  const r = express.Router();
  r.use(rateLimit({ max: 120 }));
  r.use((req, res, next) => (isSuper(req) ? next() : res.status(401).json({ error: 'super admin key required' })));
  r.use((req, res, next) => {
    res.on('finish', () => {
      try { audit({ tenantId: req.auditTenant || req.params?.id || null, actor: 'demo-engine', role: 'super', action: `${req.method} /internal${req.route?.path || req.path}`, target: req.path, detail: req.body?.docs ? { docs: req.body.docs.length, ref: req.body.ref || null } : null, ip: req.ip, status: res.statusCode }); } catch (e) { console.warn('[audit]', e.message); }
    });
    next();
  });
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(e.status || 500).json({ ok: false, error: e.message }));

  r.post('/demo-tenants', wrap(async (req, res) => {
    const out = await createDemoTenant(req.body, { client });
    req.auditTenant = out.tenantId;
    res.status(201).json({ ok: true, ...out });
  }));
  r.get('/demo-tenants', (req, res) => res.json({ tenants: listDemoTenants() }));
  r.get('/demo-tenants/:id/status', wrap(async (req, res) => res.json({ ok: true, ...(await demoKnowledgeStatus(req.params.id, { client })) })));
  r.post('/demo-tenants/:id/retrieve', wrap(async (req, res) => res.json({ ok: true, ...(await demoRetrieve(req.params.id, req.body?.query, { topK: req.body?.topK, client })) })));
  r.post('/demo-tenants/:id/docs', wrap(async (req, res) => res.json({ ok: true, ...(await updateDemoDocs(req.params.id, req.body, { client })) })));
  r.post('/demo-tenants/:id/convert', wrap(async (req, res) => res.json({ ok: true, ...(await convertDemoTenant(req.params.id, req.body, { client })) })));
  const previewLimit = rateLimit({ windowMs: 3600000, max: PREVIEW_PER_HOUR, key: (req) => `preview-chat:${req.params.id}` });
  r.post('/demo-tenants/:id/chat', previewLimit, wrap(async (req, res) => res.json({ ok: true, ...(await demoChat(req.params.id, req.body)) })));
  r.put('/inbound-forward/:id', wrap(async (req, res) => res.json({ ok: true, ...setInboundForward(req.params.id, req.body) })));
  r.delete('/demo-tenants/:id', wrap(async (req, res) => {
    const out = await deleteDemoTenant(req.params.id, { client });
    res.status(out.deleted ? 200 : 502).json({ ok: out.deleted, ...out });
  }));
  return r;
}
