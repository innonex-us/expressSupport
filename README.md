# ExpressSupports AI — Automated Support & Operations System

Node.js + TypeScript backend paired with a Manifest V3 Zendesk Chrome Extension (Assist Mode).

## Structure

- `packages/shared`: Shared Zod schemas and TypeScript contracts.
- `apps/backend`: Fastify API server, NVIDIA NIM AI triage, Shopify GraphQL Admin client, SQLite deduplication & metrics store, Notion sync, swappable Email adapter (`GmailProvider` / `OutlookProvider`), and `node-cron` jobs.
- `apps/extension`: Chrome Extension injected into `https://*.zendesk.com/*` that reads the open ticket (no Zendesk API needed), queries the backend, displays the matched Shopify order + AI draft reply, and lets you 1-click insert the reply, knock the warehouse, or log issues to Notion.

## Notion Databases Created

Under **ExpressSupports HQ** (`427b6b40-1833-81e1-9a51-f9fcdffae90d`):
- **Order Issues & Warehouse Escalations** (`427b6b40183381d1a6fdd661b45b0bdc`)
- **My Support Todos** (`427b6b4018338182b6ace5fa19ca439b`)
- **Daily Support Records** (`427b6b40183381da9ce7fce73ea6a93f`)

## Setup

1. Copy `.env.example` to `.env` and fill in your credentials:
   ```bash
   cp .env.example .env
   ```
2. **NVIDIA NIM API**: Create an API key at `build.nvidia.com` and set `NVIDIA_API_KEY` (and optionally `NVIDIA_MODEL`).
3. **Shopify Admin API**: In Shopify Admin → **Settings → Apps and sales channels → Develop apps**, create a custom app with `read_orders`, `read_customers`, and `read_fulfillments` scopes, and set `SHOPIFY_SHOP_DOMAIN` + `SHOPIFY_ADMIN_TOKEN`.
4. **Notion Integration**: Create an internal integration at `https://www.notion.so/my-integrations`, copy its token to `NOTION_TOKEN`, and share the **ExpressSupports HQ** page with that integration (`••• → Connections`).
5. **Email Provider (`gmail` now, `outlook` later)**:
   - Set `EMAIL_PROVIDER=gmail` and add `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`.
   - Later, switch by setting `EMAIL_PROVIDER=outlook` and filling `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET`, `OUTLOOK_REFRESH_TOKEN`.
6. **Install & Build**:
   ```bash
   npm install
   npm run build
   ```
7. **Start Backend**:
   ```bash
   npm run dev:backend
   ```
8. **Load Chrome Extension**:
   - Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.
   - Open any ticket in Zendesk (`https://<your-subdomain>.zendesk.com/agent/tickets/...`) and click **Analyze Ticket & Check Shopify**.
