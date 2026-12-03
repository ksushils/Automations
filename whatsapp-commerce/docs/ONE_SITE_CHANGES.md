# One public website: changes on branch `one-site`

The marketing pages move to the Karat marketing site (growth.karatit.com). This app keeps the product: the dashboard, chat, widget, WhatsApp, the APIs, `/try`, receipts and the legal pages. There are five changes. Each one is off, or behaves as before, until you set it up.

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `MARKETING_SITE_URL` | `https://growth.karatit.com` | The marketing site's address (no trailing slash needed). Used by the "Powered by" link, the pricing link helper and the redirects. |
| `MARKETING_REDIRECTS` | off | Set it to `1` or `true` to turn on the 301 redirects below. Any other value, or no value, means off. |

Both are read when the app starts, so restart after changing them.

## 1. Preview chat for demo-engine (internal API)

`POST /api/internal/demo-tenants/:id/chat`

- **Auth:** the same as the rest of `/api/internal`: `Authorization: Bearer <SUPER_ADMIN_KEY>` (or one of `SUPER_ADMIN_KEYS_EXTRA`). Every call is written to the audit log.
- **Request:** `{ "message": "string, 1–500 chars", "history": [{ "role": "user" | "assistant", "text": "…" }] (optional, at most 6 turns), "sector": { "name": "Restaurant", "complianceNotes": ["…"] } (optional, at most 12 notes of up to 400 chars each) }`
- **Response 200:** `{ "ok": true, "reply": "…", "sources": [{ "doc": "Page name", "url": "https://…" | null }], "handover": false }`
- **Errors:**
  - 401: no key, or the wrong key.
  - 404: unknown shop, inactive shop, or a shop that demo-engine didn't create (`settings.demo.source !== 'demo-engine'`).
  - 400: bad input.
  - 429: more than 30 calls an hour for that shop.

How it works (`previewReply` in `src/bot/engine.js`, which calls `directTurn` in `src/ai/direct.js`):

- **Same engine as the website chat.** The answer comes from the shop's own Direct AI turn. That means the same system prompt, the local knowledge index, the catalogue, the injection guard, and the price, time, place and contact guards.
- **Questions only.** Store tools (cart and checkout) are off. Nothing is written to the inbox. Nothing is sent to anyone: no WhatsApp, no staff alerts and no emails.
- **History.** The conversation comes from `history`, not from the message log.
- **Sector rules.** `sector.complianceNotes` go into a separate system message wrapped in `<operator_rules>…</operator_rules>`. The message says the rules come from the operator, not the customer. Angle brackets are removed from the notes so they can't close the block. The notes are never sent as user content.
- **Usage.** AI usage is counted the same way as for every other reply (`ai_tokens`, `ai_cost_micro`, `ai_calls`), and the plan's AI limit applies. The answer is also recorded in the shop's "Verified answers" log, with a `preview:…` chat id.
- **When the AI can't answer:** the AI is off, over budget or returns an error. The endpoint never returns an error in that case. It replies with the keyword answer from the knowledge base, or with "I'm not sure about that one – the <shop> team will get back to you." (`handover: true`).
- **Handover.** `handover` is true when the assistant used `[HANDOVER]` or offered to get a person.
- **Dify shops.** Demo shops that use Dify are also answered by the Direct AI engine here, from the same documents in the local index. Dify's chat API can't take caller-supplied history or operator rules.

## 2. "Growth" is shown as "Pro"

Only the label changes, in:

- `PLANS.growth.label`
- the public pricing and marketing pages
- the signup plan cards
- the guides
- the dashboard (labels come from `PLANS`)
- the operator's Stripe price field

The plan key stays `growth`, so these are unchanged:

- stored `tenants.plan` values
- `STRIPE_PRICE_GROWTH` and `stripePriceGrowth`
- the Stripe lookup key `wc_growth_monthly_gbp_79`

Stripe "Create automatically" still finds the existing price by that lookup key, so it doesn't create a duplicate. Only a price created from scratch (on a new Stripe account) gets the product name `"<PRODUCT_NAME> Pro"`, for example "Karat IT Pro". Existing Stripe products keep their names.

The "Growth" plans of competitors on the comparison pages (Wati, Interakt) are not ours and are unchanged.

Note: the plan key `pro` is still labelled "Managed" (£249). Labels: Free, Starter, Pro (key `growth`, £79), Managed (key `pro`, £249).

## 3. "Powered by" link

On the free plan, the widget's badge now links to:

`${MARKETING_SITE_URL}/ai-assistant?utm_source=widget&utm_medium=powered_by&utm_campaign=free_plan&ref=chat-<shopId>`

The `ref=chat-<shopId>` part was already on the old link (`/?ref=chat-<shopId>`). It is how a sign-up from the link gets credited to the shop under "Refer a business", so the marketing site should pass `ref` on to `/signup?ref=…`. Nothing else in the widget script changed.

## 4. Pricing links

`marketingPricingUrl()` in `src/marketingRedirects.js` returns `${MARKETING_SITE_URL}/pricing#assistant`.

Nothing inside the app links to the public `/pricing` page today. The plan-limit and upgrade messages point to the dashboard's Billing tab, which is the in-app Stripe checkout and portal. So no existing link had to change. Use this helper for any future "see pricing" link. Stripe checkout and the billing portal are untouched.

## 5. 301 redirects (`MARKETING_REDIRECTS`, off by default)

The redirects are in `src/marketingRedirects.js`. It exports `MARKETING_REDIRECTS` (the map), `NEVER_REDIRECT`, `redirectTarget()` and the middleware. The middleware is mounted early in `src/server.js`, right after the security headers.

A request is redirected only when **all** of these are true:

- `MARKETING_REDIRECTS` is `1` or `true`
- the method is GET or HEAD
- the Host is the app's own `PUBLIC_URL` host (a shop's custom domain is never redirected)
- the path is exactly one of the paths below, with or without one trailing slash
- the path is not on the never-redirect list
- the query has no `ref` parameter. Referral links stay on this site, so the referral is remembered in this site's storage before sign-up.

The query string is kept. It goes before the `#fragment`, for example `/pricing?utm_source=x` → `…/pricing?utm_source=x#assistant`. Responses carry `Cache-Control: public, max-age=3600`.

### Redirect map

| This app | → Marketing site |
|---|---|
| `/` | `/ai-assistant` |
| `/how-it-works` | `/ai-assistant#how-it-works` (no such page here today; old `/#how-it-works` links land on `/ai-assistant#how-it-works` anyway, because browsers keep the fragment) |
| `/pricing` | `/pricing#assistant` |
| `/takeaways` | `/for/takeaways` |
| `/trades` | `/for/plumbers` |
| `/salons` | `/for/hairdressers` |
| `/for-cafes` | `/for/cafes` |
| `/for-florists` | `/for/florists` |
| `/for-garages` | `/for/garages` |
| `/for-cleaners` | `/for/cleaners` |
| `/for-shops` | `/for/shops` |
| `/for-clinics` | `/for/therapists` |
| `/commission-calculator` | `/tools/commission-calculator` |
| `/whatsapp-cost-calculator` | `/tools/whatsapp-cost-calculator` |
| `/whatsapp-fee-checker` | `/tools/whatsapp-fee-checker` |
| `/wati-alternative` | `/compare/wati-alternative` |
| `/interakt-alternative` | `/compare/interakt-alternative` |
| `/aisensy-alternative` | `/compare/aisensy-alternative` |
| `/examples` | `/examples` |
| `/demo` | `/ai-assistant#demo` |

POST requests are never redirected. So the "book a demo" form (`POST /demo`), `POST /calculator-email` and `POST /whatsapp-fee-checker` still work here.

### Never redirected

`/x*` means `/x` and anything that starts with it. `/x/*` means anything under `/x/`.

`/admin*`, `/signup`, `/recover*`, `/api/*`, `/webhooks/*`, `/chat*`, `/chat-widget*`, `/chat-files*`, `/c/*`, `/widget*`, `/try`, `/try/*`, `/demo-tenants*`, `/q/*`, `/help/*`, `/guides*`, `/kitchen/*`, `/kit/*`, `/f/*`, `/go/*`, `/r/*`, `/s/*`, `/v/*`, `/b/*`, `/paid`, `/oauth*`, `/meta*`, `/push*`, `/events`, `/inbound-forward`, `/hooks*`, `/tools/*`, `/dify/*`, `/health`, `/csp-report`, `/favicon.ico`, `/robots.txt`, `/sitemap.xml`, `/legal/*`, `/examples/*`.

The following were added to the list given in the brief, because they exist in this app:

- `/guides*`: product guides, linked from the dashboard's Help panel.
- `/c/*`: the full-page chat.
- `/kit/*`: the print kit.
- `/b/*`: booking calendar files.
- `/examples/*`: the examples page's JSON.

Also, any request whose Host is not the `PUBLIC_URL` host is never redirected. That covers every shop's custom domain.

### Sitemap

When redirects are on, `/sitemap.xml` leaves out the redirected pages. It keeps `/try` and the legal pages (`/legal/privacy`, `/legal/terms`, `/legal/dpa`).

## Rolling back

- **Redirects:** unset `MARKETING_REDIRECTS` (or set it to `0`) and restart. The pages are served here again at once, and the sitemap is full again. Browsers and search engines cache 301s, so a rollback may take time to show for visitors who already followed a redirect.
- **Links:** set `MARKETING_SITE_URL` to another address to point the "Powered by" and pricing links somewhere else. To go back to this app's own homepage, set it to the `PUBLIC_URL` address. The badge then links to `<PUBLIC_URL>/ai-assistant…`, which doesn't exist here, so a full rollback of the badge needs a code revert of the "Powered by" commit.
- **"Pro" label:** revert the "Show the Growth plan as Pro" commit. No data or Stripe change is involved.
- **Preview chat:** it is an extra internal route; demo-engine can simply stop calling it. No database changes were made.
