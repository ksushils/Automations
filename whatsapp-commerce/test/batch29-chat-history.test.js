// The website chat carries on after a page refresh or on the next page: the last 24 hours come back from the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { chatHistory } = await import('../src/routes/webchat.js');

test('history: typed messages, tapped button labels and replies come back; old buttons as plain text', async () => {
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const t = makeTenant();
    const sid = 'webSessionHIST000001';
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'open' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, text: 'do you have mugs?' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'menu', label: '🛍️ Browse' });
    const h = await fetch(`${base}/chat/${t.id}/history?sessionId=${sid}`).then((r) => r.json());
    const mine = h.messages.filter((m) => m.from === 'u').map((m) => m.text);
    assert.deepEqual(mine, ['do you have mugs?', '🛍️ Browse'], 'the hidden "open" action is not shown');
    assert.ok(h.messages.filter((m) => m.from === 'a').length >= 2, 'the replies are there');
    assert.ok(h.messages.every((m) => !m.buttons && !m.sections), 'no live buttons from the past');
    assert.ok(h.lastId > 0);
    // a new browser (another chat ID) sees nothing; a bad ID is refused
    assert.deepEqual((await fetch(`${base}/chat/${t.id}/history?sessionId=webSessionOTHER00001`).then((r) => r.json())).messages, []);
    assert.equal((await fetch(`${base}/chat/${t.id}/history?sessionId=x`)).status, 400);
  } finally { server.close(); }
});

test('history: only the last 24 hours, and page actions are not replayed', () => {
  const t = makeTenant();
  const wa = 'web:visitorHIST00002';
  const ins = getDb().prepare("INSERT INTO messages (tenant_id, wa_id, direction, type, body, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  ins.run(t.id, wa, 'in', 'text', JSON.stringify({ type: 'text', text: 'old question' }), '2020-01-01 10:00:00');
  ins.run(t.id, wa, 'in', 'text', JSON.stringify({ type: 'text', text: 'new question' }), new Date().toISOString().slice(0, 19).replace('T', ' '));
  ins.run(t.id, wa, 'out', 'site_cart', JSON.stringify({ type: 'site_cart', id: '1', quantity: 1 }), new Date().toISOString().slice(0, 19).replace('T', ' '));
  ins.run(t.id, wa, 'out', 'cta', JSON.stringify({ type: 'cta', text: 'Pay here', url: 'https://example.com/pay', buttonText: 'Pay' }), new Date().toISOString().slice(0, 19).replace('T', ' '));
  const h = chatHistory(t.id, wa);
  assert.deepEqual(h.messages, [{ from: 'u', text: 'new question' }, { from: 'a', text: 'Pay here', link: { url: 'https://example.com/pay', title: 'Pay' } }]);
});
