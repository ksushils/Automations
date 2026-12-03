import fs from 'node:fs';
import path from 'node:path';

// Minimal .env loader (no dependency). Existing env vars win.
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  publicUrl: (env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  databasePath: env.DATABASE_PATH || './data/whatsapp-commerce.db',
  encryptionKey: env.ENCRYPTION_KEY || '',
  superAdminKey: env.SUPER_ADMIN_KEY || '',
  // extra super-admin keys (comma separated) – lets you rotate SUPER_ADMIN_KEY without downtime
  superAdminKeysExtra: String(env.SUPER_ADMIN_KEYS_EXTRA || '').split(',').map((s) => s.trim()).filter(Boolean),
  difyBaseUrl: (env.DIFY_BASE_URL || 'https://dify.rcshopper.com/v1').replace(/\/$/, ''),
  graphVersion: env.WHATSAPP_GRAPH_VERSION || 'v26.0',
  shopifyApiVersion: env.SHOPIFY_API_VERSION || '2025-07',
};

export function assertProductionConfig() {
  const problems = [];
  if (config.encryptionKey.length < 32) problems.push('ENCRYPTION_KEY must be at least 32 characters');
  if (config.superAdminKey.length < 16) problems.push('SUPER_ADMIN_KEY must be at least 16 characters');
  return problems;
}

// Dify console access – lets this service create/update chatbot apps in your Dify automatically.
Object.assign(config, {
  difyConsoleUrl: (env.DIFY_CONSOLE_URL || config.difyBaseUrl.replace(/\/v1$/, '')).replace(/\/$/, ''),
  difyAdminApiKey: env.DIFY_ADMIN_API_KEY || '',
  difyWorkspaceId: env.DIFY_WORKSPACE_ID || '',
  difyConsoleEmail: env.DIFY_CONSOLE_EMAIL || '',
  difyConsolePassword: env.DIFY_CONSOLE_PASSWORD || '',
  difyDefaultModel: env.DIFY_DEFAULT_MODEL || '', // optional "provider|model", e.g. "langgenius/openai/openai|gpt-4o-mini"
});

// SaaS: self-serve sign-up, your own subscription billing (Stripe Billing), Meta Embedded Signup
Object.assign(config, {
  signupEnabled: env.SIGNUP_ENABLED !== 'false',
  trialDays: Number(env.TRIAL_DAYS || 14),
  platformStripeSecret: env.PLATFORM_STRIPE_SECRET_KEY || '',
  platformStripeWebhookSecret: env.PLATFORM_STRIPE_WEBHOOK_SECRET || '',
  stripePrices: { starter: env.STRIPE_PRICE_STARTER || '', growth: env.STRIPE_PRICE_GROWTH || '', pro: env.STRIPE_PRICE_PRO || '' },
  metaAppId: env.META_APP_ID || '',
  metaAppSecret: env.META_APP_SECRET || '',
  demoHostTenantId: env.DEMO_HOST_TENANT_ID || '', // the business whose WhatsApp number answers "try it on your phone" demos (src/demoHost.js)
  metaConfigId: env.META_CONFIG_ID || '', // WhatsApp Embedded Signup configuration ID (Meta app → Facebook Login for Business → Configurations)
  metaWebhookVerifyToken: env.META_WEBHOOK_VERIFY_TOKEN || '',
  alertWebhookUrl: env.ALERT_WEBHOOK_URL || '', // errors are POSTed here (Slack/Discord/n8n)
  backupDir: env.BACKUP_DIR || './data/backups',
  backupKeep: Number(env.BACKUP_KEEP || 14),
  stripeAutomaticTax: env.STRIPE_AUTOMATIC_TAX === 'true', // UK VAT etc. via Stripe Tax (enable Stripe Tax in your dashboard first)
  productName: env.PRODUCT_NAME || 'Karat IT',
  // the public marketing site (one site for every Karat product): "Powered by" link, pricing links, redirects
  marketingSiteUrl: (env.MARKETING_SITE_URL || 'https://growth.karatit.com').trim().replace(/\/+$/, ''),
  marketingRedirects: /^(1|true)$/i.test(String(env.MARKETING_REDIRECTS || '').trim()), // 301 marketing pages there (src/marketingRedirects.js); off by default
  supportEmail: env.SUPPORT_EMAIL || env.LEGAL_CONTACT_EMAIL || '',
  contactPhone: env.CONTACT_PHONE || '', // shown on the public website
  demoUrl: env.DEMO_URL || '', // optional booking link (Calendly etc.) for "Book a demo"
  siteHeroVideo: env.SITE_HERO_VIDEO ?? '/site-media/hero.mp4', // looping .mp4 behind the homepage hero; SITE_HERO_VIDEO= (empty) turns it off
  siteChatTenant: env.SITE_CHAT_TENANT || '', // shop ID whose assistant answers on your own homepage
  resendApiKey: env.RESEND_API_KEY || '', // order alert emails via resend.com
  googleClientId: env.GOOGLE_CLIENT_ID || '', // Google Calendar for bookings (OAuth client, Web application)
  googleClientSecret: env.GOOGLE_CLIENT_SECRET || '',
  googlePlacesKey: env.GOOGLE_PLACES_KEY || '', // Google stars in the chat (src/socialProof.js)
  emailFrom: env.EMAIL_FROM || '', // e.g. "RC Shopper <orders@yourdomain.com>" – the domain must be verified in Resend
});

Object.assign(config, {
  difyDatasetApiKey: env.DIFY_DATASET_API_KEY || '', // optional – otherwise created automatically via the console API
  allowPrivateFetch: env.ALLOW_PRIVATE_FETCH === 'true', // tests / internal networks only
});

// Direct AI mode – any OpenAI-compatible API (OpenRouter by default), no Dify needed
Object.assign(config, {
  aiBaseUrl: (env.AI_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
  aiApiKey: env.AI_API_KEY || '',
  aiModel: env.AI_MODEL || 'openai/gpt-4o-mini',
  // customer replies for shops on the Managed (£249, "pro") plan – e.g. anthropic/claude-sonnet-5.5; empty = same as aiModel
  aiModelPremium: env.AI_MODEL_PREMIUM || '',
  // OpenRouter routing: only these providers (comma list, e.g. "openai,anthropic") and no data retention / training
  aiProviderOrder: (env.AI_PROVIDER_ORDER || '').split(',').map((s) => s.trim()).filter(Boolean),
  aiZeroRetention: env.AI_ZERO_RETENTION !== 'false',
  // Voice notes: a model that accepts audio (WhatsApp sends OGG/Opus). Empty AI_AUDIO_MODEL = voice notes off.
  resendWebhookSecret: env.RESEND_WEBHOOK_SECRET || '', // whsec_… from Resend → Webhooks (bounces, complaints, deliveries)
  billingGraceDays: Number(env.BILLING_GRACE_DAYS ?? 7), // days a shop keeps working after a failed subscription payment
  referralPercent: Number(env.REFERRAL_PERCENT ?? 20), // partners and referring businesses earn this % of each referred plan
  aiAudioModel: env.AI_AUDIO_MODEL ?? 'google/gemini-2.5-flash',
  aiAudioProviders: (env.AI_AUDIO_PROVIDERS || '').split(',').map((s) => s.trim()).filter(Boolean),
  aiRequireZdr: env.AI_REQUIRE_ZDR === 'true', // only zero-data-retention endpoints (check your model + providers support it first)
  embeddingsBaseUrl: (env.EMBEDDINGS_BASE_URL || env.AI_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
  embeddingsApiKey: env.EMBEDDINGS_API_KEY || env.AI_API_KEY || '',
  embeddingsModel: env.EMBEDDINGS_MODEL || '', // e.g. text-embedding-3-small – empty = automatic (below) or keyword search only
  embeddingsAuto: env.EMBEDDINGS_AUTO !== 'false', // no EMBEDDINGS_MODEL: use the OpenRouter AI key with openai/text-embedding-3-small
  // Fallback prices (USD per million tokens) when the provider doesn't report cost (OpenRouter does)
  // Dify's licence forbids running it as a multi-tenant service without written permission.
  // Only set DIFY_LICENSED=true if you hold that permission; otherwise Dify is limited to shops you mark difyAllowed.
  difyLicensed: env.DIFY_LICENSED === 'true',
  aiPriceInPerMTok: Number(env.AI_PRICE_INPUT_PER_MTOK || 0.15),
  aiPriceOutPerMTok: Number(env.AI_PRICE_OUTPUT_PER_MTOK || 0.6),
});
