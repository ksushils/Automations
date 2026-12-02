import { getDb } from './db.js';
import { randomToken, sha256, safeEqual } from './crypto.js';
import { getTenant, authenticateAdminKey } from './tenants.js';

/*
 * One login for all your shops: an owner with several businesses (Karat Racing, RC Shopper, RC Kitout…) signs in
 * once with an account key (acc_…) and switches between shops, with full owner rights in each.
 *   - Made from inside a shop (its owner key), which becomes the first shop on the login.
 *   - Another shop joins only with that shop's own owner key, so nobody can add a shop that isn't theirs.
 *   - A shop is on at most one login. Removing it (or deleting the shop) takes it off; its own key still works.
 * The account key is shown once and stored only as a hash, like every other key.
 */

const MAX_SHOPS = 50;

/** The account a key belongs to → { id, shops: [tenantId] } or null. */
export function accountForKey(key) {
  if (!key || !String(key).startsWith('acc_')) return null;
  const row = getDb().prepare('SELECT id, key_hash FROM accounts WHERE key_hash = ?').get(sha256(key));
  if (!row || !safeEqual(row.key_hash, sha256(key))) return null;
  return { id: row.id, shops: shopIds(row.id) };
}

const shopIds = (accountId) => getDb().prepare('SELECT tenant_id FROM account_shops WHERE account_id = ? ORDER BY added_at, tenant_id').all(accountId).map((r) => r.tenant_id);

/** Does this account key open this shop? */
export function accountCanOpen(tenantId, key) {
  const a = accountForKey(key);
  return !!a && a.shops.includes(tenantId);
}

/** The login a shop is on (its id), or null. */
export const accountOfShop = (tenantId) => getDb().prepare('SELECT account_id FROM account_shops WHERE tenant_id = ?').get(tenantId)?.account_id || null;

/** Make a login from a shop. → { ok, key?, reason? } (the key is shown once) */
export function createAccount(tenantId) {
  if (!getTenant(tenantId)) return { ok: false, reason: 'No such business' };
  if (accountOfShop(tenantId)) return { ok: false, reason: 'This shop is already on a login for several shops. Sign in with that key, or remove the shop from it first.' };
  const id = `acct_${randomToken(9)}`;
  const key = `acc_${randomToken(24)}`;
  const d = getDb();
  d.prepare('INSERT INTO accounts (id, key_hash) VALUES (?, ?)').run(id, sha256(key));
  d.prepare('INSERT INTO account_shops (account_id, tenant_id) VALUES (?, ?)').run(id, tenantId);
  return { ok: true, key, accountId: id };
}

/** Add a shop to a login, proven with that shop's own owner key. */
export function addShop(accountId, tenantId, ownerKey) {
  const id = String(tenantId || '').trim();
  if (!getTenant(id) || !authenticateAdminKey(id, String(ownerKey || '').trim())) return { ok: false, reason: 'That business ID and owner key don\'t match. Use the shop\'s owner key (it starts with adm_).' };
  const on = accountOfShop(id);
  if (on === accountId) return { ok: true, already: true };
  if (on) return { ok: false, reason: 'That shop is already on another login. Remove it there first.' };
  if (shopIds(accountId).length >= MAX_SHOPS) return { ok: false, reason: `A login can hold up to ${MAX_SHOPS} shops.` };
  getDb().prepare('INSERT INTO account_shops (account_id, tenant_id) VALUES (?, ?)').run(accountId, id);
  return { ok: true };
}

/** Take a shop off a login. The last shop can't be removed (delete the login's key instead by making a new one). */
export function removeShop(accountId, tenantId) {
  const ids = shopIds(accountId);
  if (!ids.includes(tenantId)) return { ok: false, reason: 'That shop isn\'t on this login' };
  getDb().prepare('DELETE FROM account_shops WHERE account_id = ? AND tenant_id = ?').run(accountId, tenantId);
  if (ids.length === 1) getDb().prepare('DELETE FROM accounts WHERE id = ?').run(accountId); // nothing left to open
  return { ok: true };
}

/** A new key for the login (the old one stops working at once). */
export function rotateAccountKey(accountId) {
  const key = `acc_${randomToken(24)}`;
  const r = getDb().prepare('UPDATE accounts SET key_hash = ? WHERE id = ?').run(sha256(key), accountId);
  return r.changes ? { ok: true, key } : { ok: false, reason: 'No such login' };
}

/** Each shop on the login with today's figures, for the "Your shops" page. */
export function accountOverview(accountId) {
  const d = getDb();
  return shopIds(accountId).map((id) => {
    const t = getTenant(id);
    if (!t) return null;
    const today = d.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(subtotal), 0) AS v FROM orders WHERE tenant_id = ? AND date(created_at) = date('now') AND status != 'cancelled'").get(id);
    const chats = d.prepare("SELECT COUNT(DISTINCT wa_id) AS n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= datetime('now', '-1 day')").get(id);
    return { id, name: t.settings.business?.name || t.name, plan: t.plan, active: !!t.active, ordersToday: today.n, salesToday: Math.round(today.v * 100) / 100, chats24h: chats.n, currency: t.settings.business?.currencySymbol || '£' };
  }).filter(Boolean);
}
