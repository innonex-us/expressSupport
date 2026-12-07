import { Pool } from "pg";
import type { DailyMetrics } from "@express-supports/shared";
import { env } from "../config/env.js";
import type { ProductAnalyticsRow } from "./sqlite.js";

function getTodayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface CustomerHistoryEntry {
  ticketId: string;
  orderNumber: string | null;
  customerEmail: string | null;
  decision: string;
  resolved: boolean;
  warehouseKnocked: boolean;
  issueCategory: string | null;
  summary: string | null;
  updatedAt: string;
}

/**
 * Lakebase Postgres store backed by node-postgres (`pg`).
 * Uses pooled `DATABASE_URL` for runtime queries and direct `DATABASE_URL_UNPOOLED` for schema migrations.
 */
export class PostgresSupportStore {
  private pool: Pool;
  private migrationUrl: string;

  constructor(
    connectionString = env.DATABASE_URL,
    unpooledConnectionString = env.DATABASE_URL_UNPOOLED,
  ) {
    if (!connectionString) {
      throw new Error("DATABASE_URL is required for PostgresSupportStore");
    }
    this.pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
    this.pool.on("error", (err) => {
      console.error("Unexpected Postgres pool error:", err);
    });
    this.migrationUrl = unpooledConnectionString || connectionString;
  }

  async migrate(): Promise<void> {
    const migrationPool = new Pool({
      connectionString: this.migrationUrl,
      max: 2,
    });
    try {
      await migrationPool.query(`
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
          email_draft_id TEXT,
          email_draft_url TEXT,
          summary TEXT,
          date_key TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ticket_products (
          ticket_id TEXT NOT NULL,
          product_name TEXT NOT NULL,
          sku TEXT,
          order_value DOUBLE PRECISION NOT NULL DEFAULT 0,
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
    } finally {
      await migrationPool.end();
    }
  }

  async ping(): Promise<{ ok: boolean; database: string; now: string }> {
    const res = await this.pool.query<{ db: string; now: string }>(
      "SELECT current_database() AS db, now()::text AS now",
    );
    return {
      ok: true,
      database: res.rows[0]?.db ?? "unknown",
      now: res.rows[0]?.now ?? new Date().toISOString(),
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async recordTicketAnalysis(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    decision: string;
    summary: string;
    issueCategory?: string | null;
  }): Promise<void> {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    await this.pool.query(
      `INSERT INTO processed_tickets (
        ticket_id, order_number, customer_email, decision,
        issue_category, summary, date_key, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT(ticket_id) DO UPDATE SET
        order_number = COALESCE(EXCLUDED.order_number, processed_tickets.order_number),
        customer_email = COALESCE(EXCLUDED.customer_email, processed_tickets.customer_email),
        decision = EXCLUDED.decision,
        issue_category = COALESCE(EXCLUDED.issue_category, processed_tickets.issue_category),
        summary = EXCLUDED.summary,
        updated_at = EXCLUDED.updated_at`,
      [
        input.ticketId,
        input.orderNumber,
        input.customerEmail,
        input.decision,
        input.issueCategory ?? null,
        input.summary,
        dateKey,
        now,
        now,
      ],
    );
  }

  async getTicketNotionState(ticketId: string): Promise<{
    notionPageId: string | null;
    notionIssueUrl: string | null;
    emailDraftId: string | null;
    emailDraftUrl: string | null;
  }> {
    const res = await this.pool.query<{
      notion_page_id: string | null;
      notion_issue_url: string | null;
      email_draft_id: string | null;
      email_draft_url: string | null;
    }>(
      "SELECT notion_page_id, notion_issue_url, email_draft_id, email_draft_url FROM processed_tickets WHERE ticket_id = $1",
      [ticketId],
    );
    const row = res.rows[0];
    return {
      notionPageId: row?.notion_page_id ?? null,
      notionIssueUrl: row?.notion_issue_url ?? null,
      emailDraftId: row?.email_draft_id ?? null,
      emailDraftUrl: row?.email_draft_url ?? null,
    };
  }

  async saveTicketEmailDraft(
    ticketId: string,
    draftId: string,
    draftUrl: string | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE processed_tickets
       SET email_draft_id = $1, email_draft_url = $2, updated_at = $3
       WHERE ticket_id = $4`,
      [draftId, draftUrl, new Date().toISOString(), ticketId],
    );
  }

  async getTicketTodoUrl(ticketId: string, task: string): Promise<string | null> {
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    const res = await this.pool.query<{ notion_url: string | null }>(
      "SELECT notion_url FROM ticket_todos WHERE ticket_id = $1 AND task_key = $2",
      [ticketId, taskKey],
    );
    return res.rows[0]?.notion_url ?? null;
  }

  async saveTicketTodo(
    ticketId: string,
    task: string,
    notionPageId: string,
    notionUrl: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    await this.pool.query(
      `INSERT INTO ticket_todos (
        ticket_id, task_key, notion_page_id, notion_url, date_key, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT(ticket_id, task_key) DO UPDATE SET
        notion_page_id = EXCLUDED.notion_page_id,
        notion_url = EXCLUDED.notion_url,
        date_key = EXCLUDED.date_key,
        created_at = EXCLUDED.created_at`,
      [ticketId, taskKey, notionPageId, notionUrl, dateKey, now],
    );
  }

  async saveTicketNotionPage(
    ticketId: string,
    notionPageId: string,
    notionIssueUrl: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE processed_tickets
       SET notion_page_id = $1, notion_issue_url = $2, issue_logged_flag = 1, updated_at = $3
       WHERE ticket_id = $4`,
      [notionPageId, notionIssueUrl, new Date().toISOString(), ticketId],
    );
  }

  async recordTicketExecution(input: {
    ticketId: string;
    orderNumber?: string | null;
    customerEmail?: string | null;
    resolved?: boolean;
    warehouseKnocked?: boolean;
    issueLogged?: boolean;
    notionIssueUrl?: string | null;
    notionPageId?: string | null;
    issueCategory?: string | null;
  }): Promise<void> {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const existing = await this.pool.query(
      "SELECT ticket_id FROM processed_tickets WHERE ticket_id = $1",
      [input.ticketId],
    );

    if (existing.rowCount === 0) {
      await this.pool.query(
        `INSERT INTO processed_tickets (
          ticket_id, order_number, customer_email, decision,
          resolved_flag, warehouse_knocked_flag, issue_logged_flag,
          notion_issue_url, notion_page_id, issue_category,
          date_key, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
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
        ],
      );
      return;
    }

    await this.pool.query(
      `UPDATE processed_tickets SET
        order_number = COALESCE($1, order_number),
        customer_email = COALESCE($2, customer_email),
        resolved_flag = GREATEST(resolved_flag, $3),
        warehouse_knocked_flag = GREATEST(warehouse_knocked_flag, $4),
        issue_logged_flag = GREATEST(issue_logged_flag, $5),
        notion_issue_url = COALESCE($6, notion_issue_url),
        notion_page_id = COALESCE($7, notion_page_id),
        issue_category = COALESCE($8, issue_category),
        updated_at = $9
      WHERE ticket_id = $10`,
      [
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
      ],
    );
  }

  async recordTicketProducts(input: {
    ticketId: string;
    products: Array<{ title: string; sku: string | null }>;
    orderValue: number;
    issueCategory: string | null;
  }): Promise<ProductAnalyticsRow[]> {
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

    for (const [productName, sku] of unique.entries()) {
      await this.pool.query(
        `INSERT INTO ticket_products (
          ticket_id, product_name, sku, order_value, issue_category, date_key
        ) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT(ticket_id, product_name) DO UPDATE SET
          sku = COALESCE(EXCLUDED.sku, ticket_products.sku),
          order_value = EXCLUDED.order_value,
          issue_category = COALESCE(EXCLUDED.issue_category, ticket_products.issue_category),
          date_key = EXCLUDED.date_key`,
        [
          input.ticketId,
          productName,
          sku ?? null,
          perProductValue,
          input.issueCategory,
          dateKey,
        ],
      );
    }

    const all = await this.getAllProductAnalytics();
    return all.filter((row) => unique.has(row.productName));
  }

  async getAllProductAnalytics(): Promise<ProductAnalyticsRow[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT
        tp.product_name AS "productName",
        COALESCE(MAX(tp.sku), '') AS sku,
        COUNT(*) AS "totalTickets",
        COALESCE(SUM(CASE WHEN pt.resolved_flag = 1 OR pt.decision = 'resolve' THEN 1 ELSE 0 END), 0) AS resolved,
        COALESCE(SUM(CASE WHEN pt.warehouse_knocked_flag = 1 OR pt.decision = 'knock_warehouse' THEN 1 ELSE 0 END), 0) AS "warehouseKnocked",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Packaging' THEN 1 ELSE 0 END), 0) AS "packagingIssues",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Delivery' THEN 1 ELSE 0 END), 0) AS "deliveryIssues",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) IN ('Damaged', 'Wrong Item', 'Missing Item') THEN 1 ELSE 0 END), 0) AS "damagedWrongMissing",
        COALESCE(SUM(tp.order_value), 0) AS "affectedRevenue",
        MAX(tp.date_key) AS "lastTicketDate",
        MAX(pnp.notion_page_id) AS "notionPageId"
      FROM ticket_products tp
      LEFT JOIN processed_tickets pt ON pt.ticket_id = tp.ticket_id
      LEFT JOIN product_notion_pages pnp ON pnp.product_name = tp.product_name
      GROUP BY tp.product_name
      ORDER BY "totalTickets" DESC, "affectedRevenue" DESC`,
    );

    return res.rows.map((r) => ({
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

  async getIssueCategoryCounts(): Promise<
    Array<{ category: string; count: number }>
  > {
    const res = await this.pool.query<{ category: string; count: string }>(
      `SELECT COALESCE(issue_category, 'General') AS category, COUNT(*) AS count
       FROM processed_tickets
       GROUP BY COALESCE(issue_category, 'General')
       ORDER BY count DESC`,
    );
    return res.rows.map((r) => ({ category: r.category, count: Number(r.count) }));
  }

  async saveProductNotionPageId(
    productName: string,
    notionPageId: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO product_notion_pages (product_name, notion_page_id, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT(product_name) DO UPDATE SET
         notion_page_id = EXCLUDED.notion_page_id,
         updated_at = EXCLUDED.updated_at`,
      [productName, notionPageId, new Date().toISOString()],
    );
  }

  async hasProcessedEmail(messageId: string): Promise<boolean> {
    const res = await this.pool.query(
      "SELECT message_id FROM processed_emails WHERE message_id = $1",
      [messageId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markEmailProcessed(input: {
    messageId: string;
    provider: string;
    sender: string;
    subject: string;
    todosCreated: number;
  }): Promise<void> {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    await this.pool.query(
      `INSERT INTO processed_emails (
        message_id, provider, sender, subject, todos_created, date_key, processed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT(message_id) DO UPDATE SET
        provider = EXCLUDED.provider,
        sender = EXCLUDED.sender,
        subject = EXCLUDED.subject,
        todos_created = EXCLUDED.todos_created,
        date_key = EXCLUDED.date_key,
        processed_at = EXCLUDED.processed_at`,
      [
        input.messageId,
        input.provider,
        input.sender,
        input.subject,
        input.todosCreated,
        dateKey,
        now,
      ],
    );
  }

  async getDailyMetrics(dateKey = getTodayDateString()): Promise<DailyMetrics> {
    const ticketRes = await this.pool.query<Record<string, string>>(
      `SELECT
        COUNT(*) AS "ticketsAnalyzed",
        COALESCE(SUM(CASE WHEN decision = 'resolve' OR resolved_flag = 1 THEN 1 ELSE 0 END), 0) AS "autoDraftedResolved",
        COALESCE(SUM(warehouse_knocked_flag), 0) AS "warehouseKnocked",
        COALESCE(SUM(issue_logged_flag), 0) AS "issuesLogged"
      FROM processed_tickets
      WHERE date_key = $1`,
      [dateKey],
    );
    const ticketStats = ticketRes.rows[0];

    const emailRes = await this.pool.query<Record<string, string>>(
      `SELECT
        COUNT(*) AS "emailsScanned",
        COALESCE(SUM(todos_created), 0) AS "todosCreated"
      FROM processed_emails
      WHERE date_key = $1`,
      [dateKey],
    );
    const emailStats = emailRes.rows[0];

    const ticketTodoRes = await this.pool.query<Record<string, string>>(
      `SELECT COUNT(*) AS "ticketTodosCreated"
       FROM ticket_todos
       WHERE date_key = $1`,
      [dateKey],
    );
    const ticketTodoStats = ticketTodoRes.rows[0];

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

  async getDailyTicketSummaries(
    dateKey = getTodayDateString(),
  ): Promise<string[]> {
    const res = await this.pool.query<{
      ticket_id: string;
      order_number: string | null;
      decision: string;
      summary: string | null;
    }>(
      `SELECT ticket_id, order_number, decision, summary
       FROM processed_tickets
       WHERE date_key = $1
       ORDER BY updated_at DESC
       LIMIT 50`,
      [dateKey],
    );

    return res.rows.map(
      (r) =>
        `Ticket #${r.ticket_id} (Order ${r.order_number ?? "N/A"}) [${r.decision}]: ${r.summary ?? "No summary"}`,
    );
  }

  async getDailyNotionPageId(dateKey: string): Promise<string | null> {
    const res = await this.pool.query<{ notion_page_id: string | null }>(
      "SELECT notion_page_id FROM daily_records WHERE date_key = $1",
      [dateKey],
    );
    return res.rows[0]?.notion_page_id ?? null;
  }

  async saveDailyNotionPageId(
    dateKey: string,
    notionPageId: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO daily_records (date_key, notion_page_id, synced_at)
       VALUES ($1, $2, $3)
       ON CONFLICT(date_key) DO UPDATE SET
         notion_page_id = EXCLUDED.notion_page_id,
         synced_at = EXCLUDED.synced_at`,
      [dateKey, notionPageId, new Date().toISOString()],
    );
  }

  async getDailyReportSubpageId(dateKey: string): Promise<string | null> {
    const res = await this.pool.query<{
      notion_report_page_id: string | null;
    }>(
      "SELECT notion_report_page_id FROM daily_records WHERE date_key = $1",
      [dateKey],
    );
    return res.rows[0]?.notion_report_page_id ?? null;
  }

  async saveDailyReportSubpageId(
    dateKey: string,
    reportPageId: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO daily_records (date_key, notion_report_page_id, synced_at)
       VALUES ($1, $2, $3)
       ON CONFLICT(date_key) DO UPDATE SET
         notion_report_page_id = EXCLUDED.notion_report_page_id,
         synced_at = EXCLUDED.synced_at`,
      [dateKey, reportPageId, new Date().toISOString()],
    );
  }

  async getKvState(key: string): Promise<string | null> {
    const res = await this.pool.query<{ value: string }>(
      "SELECT value FROM kv_state WHERE key = $1",
      [key],
    );
    return res.rows[0]?.value ?? null;
  }

  async saveKvState(key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO kv_state (key, value, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT(key) DO UPDATE SET
         value = EXCLUDED.value,
         updated_at = EXCLUDED.updated_at`,
      [key, value, new Date().toISOString()],
    );
  }

  async getCustomerHistory(input: {
    customerEmail: string | null;
    orderNumber: string | null;
    currentTicketId: string;
  }): Promise<CustomerHistoryEntry[]> {
    const email = input.customerEmail?.trim().toLowerCase() || "";
    const orderClean = (input.orderNumber?.trim() || "").replace(/^#/, "");
    if (!email && !orderClean) return [];

    const res = await this.pool.query<{
      ticket_id: string;
      order_number: string | null;
      customer_email: string | null;
      decision: string;
      resolved_flag: number;
      warehouse_knocked_flag: number;
      issue_category: string | null;
      summary: string | null;
      updated_at: string;
    }>(
      `SELECT ticket_id, order_number, customer_email, decision,
              resolved_flag, warehouse_knocked_flag, issue_category,
              summary, updated_at
       FROM processed_tickets
       WHERE ($1 <> '' AND LOWER(COALESCE(customer_email, '')) = $1)
          OR ($2 <> '' AND REPLACE(COALESCE(order_number, ''), '#', '') = $2)
          OR ticket_id = $3
       ORDER BY updated_at DESC
       LIMIT 8`,
      [email, orderClean, input.currentTicketId],
    );

    return res.rows.map((r) => ({
      ticketId: r.ticket_id,
      orderNumber: r.order_number,
      customerEmail: r.customer_email,
      decision: r.decision,
      resolved: Boolean(r.resolved_flag),
      warehouseKnocked: Boolean(r.warehouse_knocked_flag),
      issueCategory: r.issue_category,
      summary: r.summary,
      updatedAt: r.updated_at,
    }));
  }
}
