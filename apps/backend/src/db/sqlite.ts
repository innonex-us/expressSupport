import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DailyMetrics } from "@express-supports/shared";
import { env } from "../config/env.js";

function getTodayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface ProductAnalyticsRow {
  productName: string;
  sku: string;
  totalTickets: number;
  resolved: number;
  warehouseKnocked: number;
  packagingIssues: number;
  deliveryIssues: number;
  damagedWrongMissing: number;
  affectedRevenue: number;
  lastTicketDate: string;
  notionPageId: string | null;
}

export class SupportStore {
  private db: DatabaseSync;

  constructor(dbPath = env.SQLITE_PATH) {
    const resolved = path.resolve(process.cwd(), dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.migrate();
  }

  private safeAddColumn(table: string, columnDef: string): void {
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
    } catch {
      // column already exists
    }
  }

  private migrate(): void {
    this.db.exec(`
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
    `);

    this.safeAddColumn("processed_tickets", "notion_page_id TEXT");
    this.safeAddColumn("processed_tickets", "issue_category TEXT");
    this.safeAddColumn("processed_tickets", "email_draft_id TEXT");
    this.safeAddColumn("processed_tickets", "email_draft_url TEXT");
    this.safeAddColumn("daily_records", "notion_report_page_id TEXT");
  }

  recordTicketAnalysis(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    decision: string;
    summary: string;
    issueCategory?: string | null;
  }): void {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    this.db
      .prepare(
        `INSERT INTO processed_tickets (
          ticket_id, order_number, customer_email, decision,
          issue_category, summary, date_key, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(ticket_id) DO UPDATE SET
          order_number = COALESCE(excluded.order_number, processed_tickets.order_number),
          customer_email = COALESCE(excluded.customer_email, processed_tickets.customer_email),
          decision = excluded.decision,
          issue_category = COALESCE(excluded.issue_category, processed_tickets.issue_category),
          summary = excluded.summary,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.ticketId,
        input.orderNumber,
        input.customerEmail,
        input.decision,
        input.issueCategory ?? null,
        input.summary,
        dateKey,
        now,
        now,
      );
  }

  getTicketNotionState(ticketId: string): {
    notionPageId: string | null;
    notionIssueUrl: string | null;
    emailDraftId: string | null;
    emailDraftUrl: string | null;
  } {
    const row = this.db
      .prepare(
        "SELECT notion_page_id, notion_issue_url, email_draft_id, email_draft_url FROM processed_tickets WHERE ticket_id = ?",
      )
      .get(ticketId) as
      | {
          notion_page_id: string | null;
          notion_issue_url: string | null;
          email_draft_id: string | null;
          email_draft_url: string | null;
        }
      | undefined;
    return {
      notionPageId: row?.notion_page_id ?? null,
      notionIssueUrl: row?.notion_issue_url ?? null,
      emailDraftId: row?.email_draft_id ?? null,
      emailDraftUrl: row?.email_draft_url ?? null,
    };
  }

  saveTicketEmailDraft(
    ticketId: string,
    draftId: string,
    draftUrl: string | null,
  ): void {
    this.db
      .prepare(
        `UPDATE processed_tickets
         SET email_draft_id = ?, email_draft_url = ?, updated_at = ?
         WHERE ticket_id = ?`,
      )
      .run(draftId, draftUrl, new Date().toISOString(), ticketId);
  }

  getTicketTodoUrl(ticketId: string, task: string): string | null {
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    const row = this.db
      .prepare(
        "SELECT notion_url FROM ticket_todos WHERE ticket_id = ? AND task_key = ?",
      )
      .get(ticketId, taskKey) as { notion_url: string | null } | undefined;
    return row?.notion_url ?? null;
  }

  saveTicketTodo(
    ticketId: string,
    task: string,
    notionPageId: string,
    notionUrl: string,
  ): void {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ticket_todos (
          ticket_id, task_key, notion_page_id, notion_url, date_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(ticketId, taskKey, notionPageId, notionUrl, dateKey, now);
  }

  saveTicketNotionPage(
    ticketId: string,
    notionPageId: string,
    notionIssueUrl: string,
  ): void {
    this.db
      .prepare(
        `UPDATE processed_tickets
         SET notion_page_id = ?, notion_issue_url = ?, issue_logged_flag = 1, updated_at = ?
         WHERE ticket_id = ?`,
      )
      .run(notionPageId, notionIssueUrl, new Date().toISOString(), ticketId);
  }

  recordTicketExecution(input: {
    ticketId: string;
    orderNumber?: string | null;
    customerEmail?: string | null;
    resolved?: boolean;
    warehouseKnocked?: boolean;
    issueLogged?: boolean;
    notionIssueUrl?: string | null;
    notionPageId?: string | null;
    issueCategory?: string | null;
  }): void {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const existing = this.db
      .prepare("SELECT ticket_id FROM processed_tickets WHERE ticket_id = ?")
      .get(input.ticketId);

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO processed_tickets (
            ticket_id, order_number, customer_email, decision,
            resolved_flag, warehouse_knocked_flag, issue_logged_flag,
            notion_issue_url, notion_page_id, issue_category,
            date_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.ticketId,
          input.orderNumber ?? null,
          input.customerEmail ?? null,
          input.warehouseKnocked ? "knock_warehouse" : "resolve",
          input.resolved ? 1 : 0,
          input.warehouseKnocked ? 1 : 0,
          input.issueLogged ? 1 : 0,
          input.notionIssueUrl ?? null,
          input.notionPageId ?? null,
          input.issueCategory ?? null,
          dateKey,
          now,
          now,
        );
      return;
    }

    this.db
      .prepare(
        `UPDATE processed_tickets SET
          order_number = COALESCE(?, order_number),
          customer_email = COALESCE(?, customer_email),
          resolved_flag = MAX(resolved_flag, ?),
          warehouse_knocked_flag = MAX(warehouse_knocked_flag, ?),
          issue_logged_flag = MAX(issue_logged_flag, ?),
          notion_issue_url = COALESCE(?, notion_issue_url),
          notion_page_id = COALESCE(?, notion_page_id),
          issue_category = COALESCE(?, issue_category),
          updated_at = ?
        WHERE ticket_id = ?`,
      )
      .run(
        input.orderNumber ?? null,
        input.customerEmail ?? null,
        input.resolved ? 1 : 0,
        input.warehouseKnocked ? 1 : 0,
        input.issueLogged ? 1 : 0,
        input.notionIssueUrl ?? null,
        input.notionPageId ?? null,
        input.issueCategory ?? null,
        now,
        input.ticketId,
      );
  }

  recordTicketProducts(input: {
    ticketId: string;
    products: Array<{ title: string; sku: string | null }>;
    orderValue: number;
    issueCategory: string | null;
  }): ProductAnalyticsRow[] {
    const dateKey = getTodayDateString();
    const unique = new Map<string, string | null>();
    for (const p of input.products) {
      const name = p.title.trim();
      if (name && !unique.has(name)) {
        unique.set(name, p.sku);
      }
    }

    if (unique.size === 0) {
      unique.set("General / Unknown", null);
    }

    const perProductValue =
      unique.size > 0 ? Number((input.orderValue / unique.size).toFixed(2)) : 0;

    const stmt = this.db.prepare(`
      INSERT INTO ticket_products (
        ticket_id, product_name, sku, order_value, issue_category, date_key
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id, product_name) DO UPDATE SET
        sku = COALESCE(excluded.sku, ticket_products.sku),
        order_value = excluded.order_value,
        issue_category = COALESCE(excluded.issue_category, ticket_products.issue_category),
        date_key = excluded.date_key
    `);

    for (const [productName, sku] of unique.entries()) {
      stmt.run(
        input.ticketId,
        productName,
        sku ?? null,
        perProductValue,
        input.issueCategory,
        dateKey,
      );
    }

    const all = this.getAllProductAnalytics();
    return all.filter((row) => unique.has(row.productName));
  }

  getAllProductAnalytics(): ProductAnalyticsRow[] {
    const rows = this.db
      .prepare(
        `SELECT
          tp.product_name AS productName,
          COALESCE(MAX(tp.sku), '') AS sku,
          COUNT(*) AS totalTickets,
          COALESCE(SUM(CASE WHEN pt.resolved_flag = 1 OR pt.decision = 'resolve' THEN 1 ELSE 0 END), 0) AS resolved,
          COALESCE(SUM(CASE WHEN pt.warehouse_knocked_flag = 1 OR pt.decision = 'knock_warehouse' THEN 1 ELSE 0 END), 0) AS warehouseKnocked,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Packaging' THEN 1 ELSE 0 END), 0) AS packagingIssues,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Delivery' THEN 1 ELSE 0 END), 0) AS deliveryIssues,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) IN ('Damaged', 'Wrong Item', 'Missing Item') THEN 1 ELSE 0 END), 0) AS damagedWrongMissing,
          COALESCE(SUM(tp.order_value), 0) AS affectedRevenue,
          MAX(tp.date_key) AS lastTicketDate,
          pnp.notion_page_id AS notionPageId
        FROM ticket_products tp
        LEFT JOIN processed_tickets pt ON pt.ticket_id = tp.ticket_id
        LEFT JOIN product_notion_pages pnp ON pnp.product_name = tp.product_name
        GROUP BY tp.product_name
        ORDER BY totalTickets DESC, affectedRevenue DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      productName: String(r.productName),
      sku: String(r.sku ?? ""),
      totalTickets: Number(r.totalTickets ?? 0),
      resolved: Number(r.resolved ?? 0),
      warehouseKnocked: Number(r.warehouseKnocked ?? 0),
      packagingIssues: Number(r.packagingIssues ?? 0),
      deliveryIssues: Number(r.deliveryIssues ?? 0),
      damagedWrongMissing: Number(r.damagedWrongMissing ?? 0),
      affectedRevenue: Number(Number(r.affectedRevenue ?? 0).toFixed(2)),
      lastTicketDate: String(r.lastTicketDate ?? getTodayDateString()),
      notionPageId: r.notionPageId ? String(r.notionPageId) : null,
    }));
  }

  getIssueCategoryCounts(): Array<{ category: string; count: number }> {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(issue_category, 'General') AS category, COUNT(*) AS count
         FROM processed_tickets
         GROUP BY COALESCE(issue_category, 'General')
         ORDER BY count DESC`,
      )
      .all() as Array<{ category: string; count: number }>;
    return rows.map((r) => ({ category: r.category, count: Number(r.count) }));
  }

  saveProductNotionPageId(productName: string, notionPageId: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO product_notion_pages (product_name, notion_page_id, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(productName, notionPageId, new Date().toISOString());
  }

  hasProcessedEmail(messageId: string): boolean {
    const row = this.db
      .prepare("SELECT message_id FROM processed_emails WHERE message_id = ?")
      .get(messageId);
    return Boolean(row);
  }

  markEmailProcessed(input: {
    messageId: string;
    provider: string;
    sender: string;
    subject: string;
    todosCreated: number;
  }): void {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO processed_emails (
          message_id, provider, sender, subject, todos_created, date_key, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.provider,
        input.sender,
        input.subject,
        input.todosCreated,
        dateKey,
        now,
      );
  }

  getDailyMetrics(dateKey = getTodayDateString()): DailyMetrics {
    const ticketStats = this.db
      .prepare(
        `SELECT
          COUNT(*) AS ticketsAnalyzed,
          COALESCE(SUM(CASE WHEN decision = 'resolve' OR resolved_flag = 1 THEN 1 ELSE 0 END), 0) AS autoDraftedResolved,
          COALESCE(SUM(warehouse_knocked_flag), 0) AS warehouseKnocked,
          COALESCE(SUM(issue_logged_flag), 0) AS issuesLogged
        FROM processed_tickets
        WHERE date_key = ?`,
      )
      .get(dateKey) as Record<string, number>;

    const emailStats = this.db
      .prepare(
        `SELECT
          COUNT(*) AS emailsScanned,
          COALESCE(SUM(todos_created), 0) AS todosCreated
        FROM processed_emails
        WHERE date_key = ?`,
      )
      .get(dateKey) as Record<string, number>;

    const ticketTodoStats = this.db
      .prepare(
        `SELECT COUNT(*) AS ticketTodosCreated
         FROM ticket_todos
         WHERE date_key = ?`,
      )
      .get(dateKey) as Record<string, number>;

    return {
      date: dateKey,
      ticketsAnalyzed: Number(ticketStats?.ticketsAnalyzed ?? 0),
      autoDraftedResolved: Number(ticketStats?.autoDraftedResolved ?? 0),
      warehouseKnocked: Number(ticketStats?.warehouseKnocked ?? 0),
      issuesLogged: Number(ticketStats?.issuesLogged ?? 0),
      emailsScanned: Number(emailStats?.emailsScanned ?? 0),
      todosCreated:
        Number(emailStats?.todosCreated ?? 0) +
        Number(ticketTodoStats?.ticketTodosCreated ?? 0),
    };
  }

  getDailyTicketSummaries(dateKey = getTodayDateString()): string[] {
    const rows = this.db
      .prepare(
        `SELECT ticket_id, order_number, decision, summary
         FROM processed_tickets
         WHERE date_key = ?
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
      .all(dateKey) as Array<{
      ticket_id: string;
      order_number: string | null;
      decision: string;
      summary: string | null;
    }>;

    return rows.map(
      (r) =>
        `Ticket #${r.ticket_id} (Order ${r.order_number ?? "N/A"}) [${r.decision}]: ${r.summary ?? "No summary"}`,
    );
  }

  getDailyNotionPageId(dateKey: string): string | null {
    const row = this.db
      .prepare("SELECT notion_page_id FROM daily_records WHERE date_key = ?")
      .get(dateKey) as { notion_page_id: string | null } | undefined;
    return row?.notion_page_id ?? null;
  }

  saveDailyNotionPageId(dateKey: string, notionPageId: string): void {
    this.db
      .prepare(
        `INSERT INTO daily_records (date_key, notion_page_id, synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT(date_key) DO UPDATE SET
           notion_page_id = excluded.notion_page_id,
           synced_at = excluded.synced_at`,
      )
      .run(dateKey, notionPageId, new Date().toISOString());
  }

  getDailyReportSubpageId(dateKey: string): string | null {
    const row = this.db
      .prepare(
        "SELECT notion_report_page_id FROM daily_records WHERE date_key = ?",
      )
      .get(dateKey) as { notion_report_page_id: string | null } | undefined;
    return row?.notion_report_page_id ?? null;
  }

  saveDailyReportSubpageId(dateKey: string, reportPageId: string): void {
    this.db
      .prepare(
        `INSERT INTO daily_records (date_key, notion_report_page_id, synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT(date_key) DO UPDATE SET
           notion_report_page_id = excluded.notion_report_page_id,
           synced_at = excluded.synced_at`,
      )
      .run(dateKey, reportPageId, new Date().toISOString());
  }

  getKvState(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM kv_state WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  saveKvState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  }
}
