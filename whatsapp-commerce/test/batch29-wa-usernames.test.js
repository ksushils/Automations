// WhatsApp usernames: a customer may arrive with only a business-scoped user ID (BSUID), no phone number.
// Their chat is keyed on that ID, replies go to it in `recipient`, and once we've seen the ID with a number the
// customer keeps their phone-number chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { processWebhookBody, customerKey } = await import('../src/whatsapp/webhook.js');
const { toGraphPayload, waLabel, waPhone, isBsuid } = await import('../src/whatsapp/cloudApi.js');

const waTenant = () => makeTenant({ whatsapp: { phoneNumberId: `PN${Math.floor(Math.random() * 1e9)}`, accessToken: 'test-token', wabaId: '' } });
const inbound = (t, m, contact) => ({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: t.settings.whatsapp.phoneNumberId }, contacts: contact ? [contact] : [], messages: [m] } }] }] });
async function withGraph(fn) {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('graph.facebook.com')) sent.push(JSON.parse(opts.body || '{}'));
    return new Response(JSON.stringify({ messages: [{ id: `wamid.out${sent.length}` }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return sent;
}

test('a username-only customer: chat keyed on the BSUID, replies sent to `recipient`, name from contacts', async () => {
  const t = waTenant();
  const bsuid = 'GB.13491208655302741918';
  const sent = await withGraph(() => processWebhookBody(inbound(t, { from_user_id: bsuid, id: 'wamid.U1', timestamp: '1760000000', type: 'text', text: { body: 'hi' } }, { user_id: bsuid, profile: { name: 'Robin', username: 'robin.races' } }), { tenantOverride: tenants.getTenant(t.id) }));
  const row = getDb().prepare("SELECT wa_id FROM messages WHERE tenant_id = ? AND direction = 'in'").get(t.id);
  assert.equal(row.wa_id, bsuid);
  const replies = sent.filter((p) => p.type && p.type !== undefined && p.messaging_product);
  assert.ok(replies.length >= 1, 'answered');
  assert.ok(replies.every((p) => p.recipient === bsuid && !p.to), JSON.stringify(replies[0]));
  assert.equal(getDb().prepare('SELECT name FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, bsuid)?.name, 'Robin');
});

test('seen with a phone number once → the same customer later arriving by BSUID only stays in their phone chat', () => {
  const t = waTenant();
  assert.equal(customerKey(t.id, '447700931001', 'GB.555'), '447700931001');
  assert.equal(customerKey(t.id, null, 'GB.555'), '447700931001', 'mapped back to the phone chat');
  assert.equal(customerKey(t.id, null, 'GB.666'), 'GB.666');
  assert.equal(customerKey(makeTenant().id, null, 'GB.555'), 'GB.555', 'per shop');
  assert.equal(customerKey(t.id, '447700931002', null), '447700931002');
});

test('helpers: phone numbers stay phone numbers; a BSUID is never shown or stored as one', () => {
  assert.deepEqual(toGraphPayload('447700900123', { type: 'text', text: 'x' }).to, '447700900123');
  const p = toGraphPayload('GB.1349120865', { type: 'text', text: 'x' });
  assert.equal(p.recipient, 'GB.1349120865'); assert.equal(p.to, undefined);
  assert.equal(waPhone('447700900123'), '+447700900123');
  assert.equal(waPhone('GB.1349120865'), null);
  assert.equal(waPhone('web:abc'), null);
  assert.match(waLabel('GB.1349120865'), /username/);
  assert.equal(waLabel('web:abc'), 'a website visitor');
  assert.equal(isBsuid('web:abc'), false);
});
