<div align="center">

# ExpressSupports AI

**Automated E-Commerce Support, Triage & Operations Copilot for Hawke & Co**

[![Node.js](https://img.shields.io/badge/Node.js-24_LTS-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?style=flat-square&logo=fastify&logoColor=white)](https://fastify.dev)
[![Chrome MV3](https://img.shields.io/badge/Chrome_Extension-MV3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![Docker](https://img.shields.io/badge/Docker-Production_Ready-2496ED?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com)
[![Shopify CLI](https://img.shields.io/badge/Shopify_CLI-5.1-7AB55C?style=flat-square&logo=shopify&logoColor=white)](https://shopify.dev)

[Features](#-key-features) • [Architecture](#-architecture) • [Docker (Production)](#-docker-production-deployment) • [Local Dev](#-local-development) • [API](#-api-reference)

</div>

---

## Overview

**ExpressSupports AI** pairs a **production-hardened Node.js + Fastify backend** with a **Manifest V3 Zendesk Chrome Side Panel Extension**. Open any Zendesk ticket and get instant Shopify order matching, `CLWCA-Ecom` live inventory, carrier delivery tracking, NVIDIA AI triage (text + images), a prioritized Notion Todo list, and ready-to-send short customer & warehouse draft emails—all in one click.

---

## Architecture

```mermaid
flowchart LR
  ZD["Zendesk Ticket Tab<br/>(Chrome Extension MV3)"] -->|NDJSON Stream| API["Fastify Backend<br/>(Node 24 Prod + SQLite)"]
  API --> SH["Shopify Admin / CLI<br/>Orders · CLWCA-Ecom Stock · Delivery"]
  API --> AI["NVIDIA NIM<br/>Triage · Vision · Todos · Short Drafts"]
  API --> GM["Gmail SMTP / IMAP<br/>Auto-Drafts · Escalation Mail"]
  API --> NT["Notion HQ<br/>Tracker · Todos · Analytics · Logs"]
  API --> ERP["Axiom ERP<br/>One-Click RDP Launcher"]
```

---

## Key Features

| Module | What It Does |
|---|---|
| **Zendesk Side Panel** | Extracts ticket thread, customer email, and attached images directly from Zendesk DOM—zero Zendesk API keys needed. |
| **Shopify Order & Stock** | Matches orders (including >60 days via `read_all_orders`) with collapsible **`CLWCA-Ecom` inventory**, Online Store status, and sibling variant chips. |
| **Delivery Intelligence** | Collapsible **Delivery Information** card showing shipping method, fulfillment/transit/delivery dates, latest carrier scan, tracking links, and Ship To address. |
| **AI Triage & Todo List** | Classifies `resolve` / `knock_warehouse` / `needs_review` (with Vision AI for photos) and auto-creates deduplicated **Notion Todos** (`Source: Zendesk`). |
| **Short, Targeted Emails** | Concise customer replies (`Best regards,\nHawke & Co Customer Support`) + natural team/warehouse draft emails that explicitly flag `0` stock at `CLWCA-Ecom` (`Thanks,\nMd. Rokon Uzzaman`). |
| **Gmail Auto-Drafts** | Uses `GMAIL_APP_PASSWORD` (SMTP + IMAP) to save real drafts directly into **Gmail Drafts** and send warehouse escalations. OAuth2 & Outlook Graph also supported. |
| **Notion HQ Sync** | Keeps Followup Tracker, Analysis History, Product Analytics (with stock & delivery columns), Todos, and Daily Reports updated automatically. |
| **Axiom ERP Launcher** | One-click **Open Axiom ERP** button copies the active order `#` and launches `data/Axiom erp.rdp` in macOS Windows App. |

---

## Docker Production Deployment

The container runs strictly in **production mode**:
- **`NODE_ENV=production`** with compiled TypeScript (`node apps/backend/dist/index.js`) — no `tsx` or dev watchers.
- **Multi-stage `node:24-slim` image** (`npm ci --omit=dev`), built-in `node:sqlite`, and automatic `/health` probe.
- **`@shopify/cli` pre-installed** with persistent volumes for SQLite (`./data`) and Shopify CLI auth (`./shopify-config`).

### 1. Build & Export Portable Bundle (Source Machine)
```bash
docker build -t express-supports-backend:latest .
mkdir -p dist-release
docker save express-supports-backend:latest | gzip > dist-release/express-supports-backend.tar.gz
(cd apps/extension/dist && zip -qr ../../../dist-release/express-supports-extension.zip .)
cp docker-compose.yml dist-release/
```
> **Cross-platform note:** On Apple Silicon Macs, pass `--platform linux/amd64` to `docker build` if targeting Windows, Intel Mac, or x86_64 Linux.
> **Security note:** Keep `express-supports-backend.tar.gz` private when `.env` is bundled inside the image—never push it to a public registry.

### 2. Load & Run in Production (Target Machine)
```bash
docker load -i express-supports-backend.tar.gz
docker compose up -d
```

### 3. Authenticate Shopify CLI Inside Docker
```bash
docker exec -it express-supports-backend shopify store auth \
  --store 01462a.myshopify.com \
  --scopes read_orders,read_all_orders,read_customers,read_products,read_inventory,read_locations
```
Open the login URL printed in the terminal to complete auth; the session persists in `./shopify-config/`.

### 4. Verify & Load Extension
1. Check health: `curl http://127.0.0.1:4000/health` → `{"ok":true,...}`
2. Unzip `express-supports-extension.zip` → open `chrome://extensions` → enable **Developer mode** → **Load unpacked**.

---

## Local Development

```bash
cp .env.example .env       # Fill in NVIDIA, Shopify, Notion, Gmail credentials
npm install                # Install all workspaces
npm run build              # Build shared, backend, and extension
npm run typecheck          # Strict TypeScript check across all packages
npm run dev:backend        # Start backend in watch mode on http://127.0.0.1:4000
```

Load the unpacked extension from `apps/extension/dist` in `chrome://extensions`.

---

## Workspace Structure

```text
expressSupports/
├── packages/shared/       # Shared Zod schemas & TypeScript contracts
├── apps/backend/          # Fastify API, AI triage, Shopify, Notion, Gmail/Outlook, SQLite, ERP
├── apps/extension/        # Chrome MV3 Side Panel, Zendesk DOM extractor & reply inserter
├── Dockerfile             # Production multi-stage Node 24 image + Shopify CLI
├── docker-compose.yml     # Production compose config with persistent volumes
└── .env.example           # Environment variable template
```

<details>
<summary><strong>Notion Workspace & Database IDs</strong></summary>

Under **ExpressSupports HQ** (`427b6b40-1833-81e1-9a51-f9fcdffae90d`):

| Database / Page | ID | Extra Columns |
|---|---|---|
| **Customer Followup & Order Tracker** | `427b6b40183381d1a6fdd661b45b0bdc` | `CLWCA-Ecom Stock`, `Delivery Status`, `Delivery Info` |
| **My Support Todos** | `427b6b4018338182b6ace5fa19ca439b` | `Source: Zendesk / Email / Manual` |
| **Daily Support Records** | `427b6b40183381da9ce7fce73ea6a93f` | Daily KPIs & summaries |
| **Product Analytics** | `428b6b4018338103ad1bd0090c72e626` | `CLWCA-Ecom Available`, `Stock Breakdown` |
| **Analysis History** | `428b6b40183381de946fd5260d173d8c` | `Stock Info`, `Delivery Status`, `Delivery Info` |
| **Customer Support Report Page** | `428b6b40183381b59bfbd7f2d936d767` | Automated daily report subpages |

</details>

<details>
<summary><strong>Key Environment Variables</strong></summary>

| Variable | Description |
|---|---|
| `NVIDIA_API_KEY` | NVIDIA NIM API key for text & vision triage |
| `SHOPIFY_SHOP_DOMAIN` | Store domain (e.g. `01462a.myshopify.com`) |
| `SHOPIFY_ADMIN_TOKEN` | Optional if using `shopify store auth` CLI |
| `SHOPIFY_STOCK_LOCATION` | Inventory location name (default: `CLWCA-Ecom`) |
| `NOTION_TOKEN` | Notion internal integration token (or `ntn` CLI) |
| `GMAIL_USER_EMAIL` / `GMAIL_APP_PASSWORD` | Gmail SMTP + IMAP App Password (recommended for Docker) |
| `WAREHOUSE_EMAIL` / `WAREHOUSE_CC_EMAILS` | Comma-separated warehouse escalation recipients |
| `AGENT_NAME` / `BRAND_NAME` | Sign-off names for team emails & customer replies |

</details>

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/health` | Backend & integration readiness (`AI`, `Shopify`, `Notion`, `Email`) |
| `POST` | `/api/tickets/analyze` | Full ticket triage, Shopify lookup, Notion sync & auto-draft |
| `POST` | `/api/tickets/analyze-stream` | Streaming NDJSON analysis for Live Progress |
| `POST` | `/api/tickets/execute` | Mark resolved, log issue, or send warehouse escalation email |
| `POST` | `/api/emails/draft` | Save an edited draft email to Gmail / Outlook Drafts |
| `POST` | `/api/emails/sync-todos` | Scan unread inbox messages and create Notion todos |
| `GET` | `/api/records/today` | Today's support activity metrics |
| `POST` | `/api/records/daily` | Sync daily record & product report subpage to Notion |
| `GET` | `/api/erp/status` | Check Axiom ERP `.rdp` file & server reachability |
| `POST` | `/api/erp/open` | Launch Axiom ERP in macOS Windows App |
