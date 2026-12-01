-- ExpressSupports AI — Cloudflare D1 Initial Schema

CREATE TABLE IF NOT EXISTS processed_tickets (
  ticket_id TEXT PRIMARY KEY,
  order_number TEXT,
  customer_email TEXT,
  decision TEXT NOT NULL,
  resolved_flag INTEGER NOT NULL DEFAULT 0,
  warehouse_knocked_flag INTEGER NOT NULL DEFAULT 0,
  issue_logged_flag INTEGER NOT NULL DEFAULT 0,
  notion_issue_url TEXT,
  notion_page_id TEXT,
  issue_category TEXT,
  summary TEXT,
  email_draft_id TEXT,
  email_draft_url TEXT,
  date_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_products (
  ticket_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  sku TEXT,
  order_value REAL NOT NULL DEFAULT 0,
  issue_category TEXT,
  date_key TEXT NOT NULL,
  PRIMARY KEY (ticket_id, product_name)
);

CREATE TABLE IF NOT EXISTS product_notion_pages (
  product_name TEXT PRIMARY KEY,
  notion_page_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_emails (
  message_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  sender TEXT,
  subject TEXT,
  todos_created INTEGER NOT NULL DEFAULT 0,
  date_key TEXT NOT NULL,
  processed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_records (
  date_key TEXT PRIMARY KEY,
  notion_page_id TEXT,
  notion_report_page_id TEXT,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_todos (
  ticket_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  notion_page_id TEXT,
  notion_url TEXT,
  date_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ticket_id, task_key)
);

CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_processed_tickets_date ON processed_tickets(date_key);
CREATE INDEX IF NOT EXISTS idx_processed_emails_date ON processed_emails(date_key);
CREATE INDEX IF NOT EXISTS idx_ticket_todos_date ON ticket_todos(date_key);
