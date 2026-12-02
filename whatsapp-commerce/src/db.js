import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { encrypt, decrypt } from './crypto.js';

let db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'starter',
  active INTEGER NOT NULL DEFAULT 1,
  admin_key_hash TEXT NOT NULL,
  tool_key_hash TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  name TEXT,
  email TEXT,
  address TEXT,
  opted_in_marketing INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT,
  UNIQUE(tenant_id, wa_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'idle',
  state_data TEXT NOT NULL DEFAULT '{}',
  cart TEXT NOT NULL DEFAULT '[]',
  dify_conversation_id TEXT,
  human_handover INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, wa_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  type TEXT NOT NULL,
  body TEXT,
  wa_message_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_tenant_wa ON messages(tenant_id, wa_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_waid ON messages(tenant_id, wa_message_id) WHERE wa_message_id IS NOT NULL AND direction = 'in';
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  store_order_id TEXT,
  store_order_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  payment_status TEXT NOT NULL DEFAULT 'unpaid',
  payment_method TEXT,
  fulfilment TEXT,
  items TEXT NOT NULL,
  subtotal REAL NOT NULL DEFAULT 0,
  currency TEXT,
  customer_name TEXT,
  address TEXT,
  notes TEXT,
  checkout_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_tenant ON orders(tenant_id, id);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff',
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- one login for several shops of the same owner (src/accounts.js)
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS account_shops (
  account_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL UNIQUE,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, tenant_id)
);
-- pictures the shop uploads for the chat: menu photo / PDF, product photos (src/showcase.js)
CREATE TABLE IF NOT EXISTS shop_files (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  name TEXT,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS flows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  triggers TEXT NOT NULL DEFAULT '{}',
  steps TEXT NOT NULL DEFAULT '[]',
  runs INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS scheduled (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  run_at TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled(done, run_at);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  template TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en_GB',
  components TEXT,
  audience TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'scheduled',
  scheduled_at TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS message_status (
  tenant_id TEXT NOT NULL,
  wa_message_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  campaign_id INTEGER,
  status TEXT NOT NULL DEFAULT 'sent',
  error TEXT,
  replied INTEGER NOT NULL DEFAULT 0,
  clicked INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, wa_message_id)
);
CREATE INDEX IF NOT EXISTS idx_msgstatus_campaign ON message_status(tenant_id, campaign_id);
CREATE TABLE IF NOT EXISTS store_events (
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  phone TEXT,
  data TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, kind, ref)
);
CREATE TABLE IF NOT EXISTS knowledge_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'text',
  url TEXT,
  mime TEXT,
  text TEXT,
  file BLOB,
  size INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  dify_document_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_kdocs_tenant ON knowledge_docs(tenant_id, status);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  name TEXT,
  service TEXT,
  day TEXT NOT NULL,          -- YYYY-MM-DD in the shop's time zone
  time TEXT NOT NULL,         -- HH:MM in the shop's time zone
  starts_at TEXT NOT NULL,    -- UTC
  status TEXT NOT NULL DEFAULT 'requested',  -- requested | awaiting_deposit | confirmed | cancelled | completed | no_show
  deposit REAL NOT NULL DEFAULT 0,
  deposit_paid INTEGER NOT NULL DEFAULT 0,
  checkout_url TEXT,
  stripe_session_id TEXT,
  notes TEXT,
  reminded_at TEXT,
  rebook_sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_bookings ON bookings(tenant_id, starts_at);
CREATE TABLE IF NOT EXISTS link_clicks (
  code TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  wa_id TEXT,
  url TEXT NOT NULL,
  kind TEXT,                 -- checkout | link
  clicks INTEGER NOT NULL DEFAULT 0,
  first_click_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_link_clicks ON link_clicks(tenant_id, created_at);
CREATE TABLE IF NOT EXISTS quality_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  score INTEGER NOT NULL,
  good INTEGER NOT NULL DEFAULT 0,
  weak INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  results TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_quality_runs ON quality_runs(tenant_id, id);
CREATE TABLE IF NOT EXISTS help_articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  doc_id INTEGER,
  views INTEGER NOT NULL DEFAULT 0,
  helpful_yes INTEGER NOT NULL DEFAULT 0,
  helpful_no INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_help_articles ON help_articles(tenant_id, status);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  wa_id TEXT,
  name TEXT, email TEXT, phone TEXT,
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'open',      -- open | pending | solved | closed
  priority TEXT NOT NULL DEFAULT 'normal',  -- low | normal | high | urgent
  assigned_to TEXT,
  channel TEXT,
  due_at TEXT, first_reply_at TEXT, solved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, number)
);
CREATE INDEX IF NOT EXISTS idx_tickets ON tickets(tenant_id, status, id);
CREATE TABLE IF NOT EXISTS ticket_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  kind TEXT NOT NULL,      -- created | reply | customer | note | status | priority | assigned
  text TEXT,
  by_name TEXT,
  public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_events ON ticket_events(ticket_id, id);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  wa_id TEXT, name TEXT, email TEXT, phone TEXT,
  request TEXT,
  items TEXT NOT NULL DEFAULT '[]',
  total REAL NOT NULL DEFAULT 0,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | sent | accepted | declined | expired
  valid_until TEXT,
  sent_at TEXT, accepted_at TEXT, followed_up_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(tenant_id, number)
);
CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  who TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chat_ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  score INTEGER NOT NULL,          -- 3 great, 2 ok, 1 not good
  handled_by TEXT NOT NULL DEFAULT 'ai', -- ai | team
  comment TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_ratings ON chat_ratings(tenant_id, id);
CREATE TABLE IF NOT EXISTS unanswered (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT,
  question TEXT NOT NULL,
  answer TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open',   -- open | answered | ignored
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_unanswered ON unanswered(tenant_id, status, id);
CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,            -- demo | calculator
  name TEXT, business TEXT, email TEXT, phone TEXT, website TEXT, message TEXT,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS stock_alerts (  -- "tell me when it's back"
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL, wa_id TEXT NOT NULL,
  product_id TEXT NOT NULL, variant_id TEXT, title TEXT, email TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_stock_alerts ON stock_alerts(notified_at, tenant_id, product_id);
CREATE TABLE IF NOT EXISTS chat_leads (  -- a visitor asked for details or a call back in the chat
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  wa_id TEXT NOT NULL, channel TEXT, kind TEXT NOT NULL,   -- kind: email | call
  topic TEXT, name TEXT, email TEXT, phone TEXT, message TEXT,
  page TEXT, source TEXT,                                   -- page they were on; ad / campaign source if known
  call_time TEXT, summary TEXT,                             -- best time to call; AI summary of the chat for the team
  status TEXT NOT NULL DEFAULT 'new',                       -- new | contacted | won | lost
  emailed INTEGER NOT NULL DEFAULT 0,                       -- brochure email sent
  marketing_opt_in INTEGER NOT NULL DEFAULT 0, opt_in_at TEXT, opt_in_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_leads ON chat_leads(tenant_id, id);
CREATE TABLE IF NOT EXISTS fee_checker_leads (  -- /whatsapp-fee-checker: who unlocked the yearly figure, with every input and result
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  name TEXT NOT NULL, email TEXT NOT NULL, provider TEXT,
  numbers INTEGER, marketing_msgs INTEGER, utility_msgs INTEGER, authentication_msgs INTEGER, service_msgs INTEGER,
  markup_pct REAL, per_message_fee_p REAL, users INTEGER, per_user_fee REAL,
  meta_cost REAL, provider_cost REAL, monthly_markup REAL, yearly_markup REAL,
  breakdown TEXT NOT NULL DEFAULT '[]', rates_checked_on TEXT,
  marketing_opt_in INTEGER NOT NULL DEFAULT 0, opt_in_text TEXT, opt_in_at TEXT,  -- PECR: unticked by default; wording and time kept
  email_sent INTEGER NOT NULL DEFAULT 0, email_error TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT,
  actor TEXT,
  role TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip TEXT,
  status INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, id);
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  doc_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  embedding BLOB
);
CREATE INDEX IF NOT EXISTS idx_chunks_tenant ON knowledge_chunks(tenant_id, doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(text, tenant_id UNINDEXED, chunk_id UNINDEXED, tokenize = 'porter unicode61');
CREATE TABLE IF NOT EXISTS consents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- granted | withdrawn
  source TEXT NOT NULL,            -- whatsapp_opt_in, whatsapp_stop, web_checkout, import:<declared>, staff, api
  wording TEXT,                    -- exact text the person agreed to
  evidence TEXT,                   -- message id, IP / user agent, import file, staff note
  actor TEXT,                      -- customer | owner | staff name
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_consents ON consents(tenant_id, wa_id, id);
-- every email the platform tries to send (transactional / marketing / system), with retries
CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT,
  kind TEXT NOT NULL DEFAULT 'transactional',
  topic TEXT,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  error TEXT,
  next_try_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_log_status ON email_log(status, next_try_at);
CREATE INDEX IF NOT EXISTS idx_email_log_tenant ON email_log(tenant_id, id);
-- every AI answer with the passages it was given and the deterministic checks (verified answers)
CREATE TABLE IF NOT EXISTS answer_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT,
  question TEXT,
  answer TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '[]',
  flags TEXT NOT NULL DEFAULT '[]',
  unsupported TEXT NOT NULL DEFAULT '[]',
  confidence TEXT,
  model TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_answer_evidence_tenant ON answer_evidence(tenant_id, id);
-- every automatic message to a customer (sent / skipped and why / failed) – follow-up guard rails
CREATE TABLE IF NOT EXISTS automation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  wa_id TEXT,
  kind TEXT NOT NULL,
  ref TEXT,
  status TEXT NOT NULL,
  channel TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_automation_log_cust ON automation_log(tenant_id, wa_id, created_at);
CREATE INDEX IF NOT EXISTS idx_automation_log_ref ON automation_log(tenant_id, kind, ref);
-- why a business cancelled or is thinking of leaving (optional, asked before the billing portal)
CREATE TABLE IF NOT EXISTS churn_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  plan TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Opportunities the owner resolved or snoozed (the items themselves are computed from live records)
CREATE TABLE IF NOT EXISTS opportunity_state (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  status TEXT NOT NULL,
  snooze_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, key)
);
-- Stripe Billing webhook events already handled (idempotency + a readable history)
CREATE TABLE IF NOT EXISTS billing_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  tenant_id TEXT,
  created INTEGER,
  note TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_billing_events_tenant ON billing_events(tenant_id, created);
CREATE TABLE IF NOT EXISTS usage (
  tenant_id TEXT NOT NULL,
  period TEXT NOT NULL,
  inbound INTEGER NOT NULL DEFAULT 0,
  outbound INTEGER NOT NULL DEFAULT 0,
  ai_calls INTEGER NOT NULL DEFAULT 0,
  orders INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, period)
);
`;

// Columns added after v1 – applied to existing databases on start.
const MIGRATIONS = {
  chat_leads: { contacted_at: 'TEXT', area: 'TEXT', answers: 'TEXT', urgent: 'INTEGER DEFAULT 0', value: 'REAL', notes: 'TEXT', won_at: 'TEXT', qualified_at: 'TEXT', closed_at: 'TEXT', value_source: 'TEXT', value_set_by: 'TEXT', value_set_at: 'TEXT' },
  quotes: { photos: "TEXT NOT NULL DEFAULT '[]'" }, // photos the customer sent in the same chat (last 2 days) // area: postcode + whether it's inside the business's areas
  email_log: { delivered_at: 'TEXT', event: 'TEXT' }, // from the Resend webhook: delivered / bounced / complained
  orders: { discount: 'REAL NOT NULL DEFAULT 0', delivery_fee: 'REAL NOT NULL DEFAULT 0', service_fee: 'REAL NOT NULL DEFAULT 0', tip: 'REAL NOT NULL DEFAULT 0',promo_code: 'TEXT', slot: 'TEXT', receipt_token: 'TEXT', paid_at: 'TEXT', reminded_at: 'TEXT', stripe_session_id: 'TEXT', recovered: 'INTEGER NOT NULL DEFAULT 0', review_sent_at: 'TEXT', review_status: 'TEXT' },
  customers: { last_inbound_at: 'TEXT', winback_sent_at: 'TEXT', tags: "TEXT NOT NULL DEFAULT '[]'", attributes: "TEXT NOT NULL DEFAULT '{}'", source: 'TEXT' },
  bookings: { reminded2_at: 'TEXT', gcal_event_id: 'TEXT', staff: 'TEXT', review_sent_at: 'TEXT', review_status: 'TEXT', completed_at: 'TEXT', confirmed_at: 'TEXT', cancelled_at: 'TEXT' },
  conversations: { assigned_to: 'TEXT', ai_paused_until: 'TEXT' }, // ai_paused_until: owner replied from the phone (coexistence)
  messages: { processed: 'INTEGER NOT NULL DEFAULT 1', attempts: 'INTEGER NOT NULL DEFAULT 0', source: 'TEXT' }, // source: phone_app | history (coexistence)
  usage: { ai_tokens: 'INTEGER NOT NULL DEFAULT 0', ai_cost_micro: 'INTEGER NOT NULL DEFAULT 0', site_cart_adds: 'INTEGER NOT NULL DEFAULT 0' }, // micro-USD; site_cart_adds: items the chat put in the shop's own basket
  tenants: { billing_event_at: 'INTEGER', payment_failed_at: 'TEXT', referred_by: 'TEXT', referral_code: 'TEXT', owner_email: 'TEXT', stripe_customer_id: 'TEXT', subscription_id: 'TEXT', subscription_status: 'TEXT', trial_ends_at: 'TEXT' },
};

// Customer outcome tracking (src/outcomes.js): lead history, an append-only event log for reporting, and read-only
// reporting keys. Booking confirm/cancel times are set by triggers so every path (chat, dashboard, Stripe) records them.
const OUTCOME_SCHEMA = `
CREATE TABLE IF NOT EXISTS lead_events (  -- each status or value change on a chat lead, with who made it
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  lead_id INTEGER NOT NULL,
  kind TEXT NOT NULL,            -- status | value
  from_status TEXT,
  to_status TEXT,
  value REAL,
  actor TEXT,                    -- owner | staff:<name> | platform | system
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lead_events ON lead_events(tenant_id, lead_id, id);
CREATE TABLE IF NOT EXISTS outcome_events (  -- append-only; seq is the reading cursor, event_id the dedup key
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  payload TEXT NOT NULL,
  UNIQUE(tenant_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_outcome_events ON outcome_events(tenant_id, seq);
CREATE TABLE IF NOT EXISTS reporting_keys (  -- read-only, one business each, revocable; only a hash is stored
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE TRIGGER IF NOT EXISTS trg_booking_confirmed_ins AFTER INSERT ON bookings WHEN NEW.status = 'confirmed' AND NEW.confirmed_at IS NULL
  BEGIN UPDATE bookings SET confirmed_at = datetime('now') WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS trg_booking_status AFTER UPDATE OF status ON bookings WHEN NEW.status != OLD.status
  BEGIN
    UPDATE bookings SET confirmed_at = COALESCE(confirmed_at, datetime('now')) WHERE id = NEW.id AND NEW.status = 'confirmed';
    UPDATE bookings SET cancelled_at = COALESCE(cancelled_at, datetime('now')) WHERE id = NEW.id AND NEW.status IN ('cancelled', 'no_show');
  END;
`;

export function initDb(file = config.databasePath) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  // WAL + synchronous=NORMAL is SQLite's recommended pairing: the database can't be corrupted, and an app crash loses
  // nothing; only the last moment of writes could be lost if the whole machine loses power. FULL (the old default)
  // waits for the disk on every write, which made each chat reply about 5× slower in the load test (scripts/loadtest.js).
  // Set SQLITE_SYNCHRONOUS=FULL to go back. busy_timeout: wait instead of failing if a backup holds a lock briefly.
  const sync = /^(OFF|NORMAL|FULL|EXTRA)$/i.test(process.env.SQLITE_SYNCHRONOUS || '') ? process.env.SQLITE_SYNCHRONOUS.toUpperCase() : 'NORMAL';
  db.exec(`PRAGMA synchronous = ${sync === 'OFF' ? 'NORMAL' : sync}; PRAGMA busy_timeout = 5000;`);
  db.exec(SCHEMA);
  for (const [table, cols] of Object.entries(MIGRATIONS)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [col, def] of Object.entries(cols)) if (!have.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_receipt ON orders(receipt_token) WHERE receipt_token IS NOT NULL");
  // Meta retries webhooks: an owner's phone message or an imported history message is stored once
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_src ON messages(tenant_id, wa_message_id) WHERE wa_message_id IS NOT NULL AND direction = 'out' AND source IS NOT NULL");
  db.exec(OUTCOME_SCHEMA);
  // Stamp-card rewards (src/loyalty.js): one row per reward code given to a customer
  db.exec(`CREATE TABLE IF NOT EXISTS loyalty_rewards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    wa_id TEXT NOT NULL,
    code TEXT NOT NULL,
    value REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_code ON loyalty_rewards(tenant_id, code);
  CREATE INDEX IF NOT EXISTS idx_loyalty_customer ON loyalty_rewards(tenant_id, wa_id);
  CREATE TABLE IF NOT EXISTS gift_vouchers (  -- src/rewards.js: sold in the chat, paid by Stripe, used once at checkout
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    code TEXT NOT NULL,
    value REAL NOT NULL,
    buyer_wa_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unpaid',
    stripe_session_id TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_voucher_code ON gift_vouchers(tenant_id, code);`);
  return db;
}

export function getDb() {
  if (!db) initDb();
  return db;
}

// ---------- Tenant settings ----------
// Secret fields are encrypted at rest. Paths are "section.field".
export const SECRET_FIELDS = [
  'whatsapp.accessToken',
  'whatsapp.appSecret',
  'whatsapp.twoStepPin',
  'dify.apiKey',
  'dify.assistApiKey',
  'dify.agentApiKey',
  'store.shopify.adminToken',
  'store.woocommerce.consumerKey',
  'store.woocommerce.consumerSecret',
  'store.custom.apiKey',
  'store.shopify.webhookSecret',
  'store.woocommerce.webhookSecret',
  'payments.stripe.secretKey',
  'payments.stripe.webhookSecret',
  'inboundForward.secret',
  'bookings.google.refreshToken',
  'kitchen.key',
];

function walk(obj, pathStr, fn) {
  const parts = pathStr.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return;
    cur = cur[parts[i]];
  }
  if (cur && typeof cur === 'object' && cur[parts.at(-1)] !== undefined) {
    cur[parts.at(-1)] = fn(cur[parts.at(-1)]);
  }
}

export function encryptSettings(settings) {
  const copy = structuredClone(settings);
  for (const f of SECRET_FIELDS) walk(copy, f, (v) => (typeof v === 'string' && !v.startsWith('enc:') ? encrypt(v) : v));
  return copy;
}

export function decryptSettings(settings) {
  const copy = structuredClone(settings);
  for (const f of SECRET_FIELDS) walk(copy, f, decrypt);
  return copy;
}

export function redactSettings(settings) {
  const copy = structuredClone(settings);
  for (const f of SECRET_FIELDS) walk(copy, f, (v) => (v ? '••••••' : v));
  return copy;
}

export function deepMerge(target, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      target[k] = deepMerge(target[k] && typeof target[k] === 'object' ? target[k] : {}, v);
    } else if (v !== '••••••') {
      // the redaction placeholder means "unchanged"
      target[k] = v;
    }
  }
  return target;
}

export const json = (s, fallback) => {
  try { return JSON.parse(s); } catch { return fallback; }
};
