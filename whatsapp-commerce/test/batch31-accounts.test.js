// One login for all your shops: made from a shop, other shops join only with their own owner key, switching works,
// removing takes a shop off, a new key stops the old one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { tenants } = await import('./helpers.js');
const { createApp } = await import('../src/server.js');

async function server(fn) {
  const s = createApp().listen(0);
  const base = `http://127.0.0.1:${s.address().port}/api`;
  const call = async (key, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  try { await fn(call); } finally { s.close(); }
}
const shop = (name) => { const { tenant, adminKey } = tenants.createTenant({ name, plan: 'pro' }); tenants.updateTenantSettings(tenant.id, { business: { name } }); return { id: tenant.id, key: adminKey }; };

test('make a login from one shop, add another with its owner key, open both, switch, remove', async () => {
  const kr = shop('Karat Racing'), rc = shop('RC Shopper'), other = shop('Someone Else');
  await server(async (call) => {
    let r = await call(kr.key, 'POST', `/tenants/${kr.id}/account`);
    assert.equal(r.status, 201);
    const acc = r.body.key;
    assert.match(acc, /^acc_/);
    r = await call(kr.key, 'POST', `/tenants/${kr.id}/account`);
    assert.equal(r.status, 400, 'a shop is on one login only');

    r = await call(acc, 'GET', '/whoami');
    assert.equal(r.body.tenantId, null);
    assert.deepEqual(r.body.account.shops.map((s) => s.name), ['Karat Racing']);

    r = await call(acc, 'POST', '/account/shops', { tenantId: rc.id, key: kr.key });
    assert.equal(r.status, 400, 'the wrong shop\'s key does not prove ownership');
    assert.match(r.body.error, /don't match/);
    r = await call(acc, 'POST', '/account/shops', { tenantId: rc.id, key: rc.key });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.shops.map((s) => s.name), ['Karat Racing', 'RC Shopper']);

    // full owner rights in each shop on the login, none in a shop that isn't
    r = await call(acc, 'GET', `/tenants/${rc.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.role, 'owner');
    r = await call(acc, 'GET', `/tenants/${kr.id}/account`);
    assert.deepEqual(r.body, { onLogin: true, viaAccount: true });
    r = await call(acc, 'GET', `/tenants/${other.id}`);
    assert.equal(r.status, 401);

    // the shops' own keys keep working, and don't open the login
    r = await call(rc.key, 'GET', `/tenants/${rc.id}`);
    assert.equal(r.status, 200);
    r = await call(rc.key, 'GET', '/account');
    assert.equal(r.status, 401);

    r = await call(acc, 'DELETE', `/account/shops/${rc.id}`);
    assert.equal(r.status, 200);
    r = await call(acc, 'GET', `/tenants/${rc.id}`);
    assert.equal(r.status, 401, 'removed: the login no longer opens it');

    r = await call(acc, 'POST', '/account/rotate');
    const fresh = r.body.key;
    assert.match(fresh, /^acc_/);
    assert.equal((await call(acc, 'GET', '/account')).status, 401, 'old key stops working');
    assert.equal((await call(fresh, 'GET', `/tenants/${kr.id}`)).status, 200);
  });
});

test('a shop already on someone\'s login can\'t be pulled onto another one; deleting a shop takes it off', async () => {
  const a = shop('Shop A'), b = shop('Shop B');
  await server(async (call) => {
    const accA = (await call(a.key, 'POST', `/tenants/${a.id}/account`)).body.key;
    const accB = (await call(b.key, 'POST', `/tenants/${b.id}/account`)).body.key;
    const r = await call(accA, 'POST', '/account/shops', { tenantId: b.id, key: b.key });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /another login/);
    tenants.deleteTenant(b.id, { force: true });
    assert.equal((await call(accB, 'GET', '/account')).body.shops.length, 0);
  });
});
