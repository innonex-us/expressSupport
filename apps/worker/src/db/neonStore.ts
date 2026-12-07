import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import type { DailyMetrics } from "@express-supports/shared";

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

export interface StoredShopifySession {
  store: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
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

export class NeonSupportStore {
  private readonly sql: NeonQueryFunction<false, false>;
  private schemaReady = false;

  constructor(databaseUrl: string) {
    if (!databaseUrl) {
      throw new Error("DATABASE_URL secret is not configured for NeonDB.");
    }
    this.sql = neon(databaseUrl);
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    await this.sql`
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
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS ticket_products (
        ticket_id TEXT NOT NULL,
        product_name TEXT NOT NULL,
        sku TEXT,
        order_value DOUBLE PRECISION NOT NULL DEFAULT 0,
        issue_category TEXT,
        date_key TEXT NOT NULL,
        PRIMARY KEY (ticket_id, product_name)
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS product_notion_pages (
        product_name TEXT PRIMARY KEY,
        notion_page_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS processed_emails (
        message_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        sender TEXT,
        subject TEXT,
        todos_created INTEGER NOT NULL DEFAULT 0,
        date_key TEXT NOT NULL,
        processed_at TEXT NOT NULL
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS daily_records (
        date_key TEXT PRIMARY KEY,
        notion_page_id TEXT,
        notion_report_page_id TEXT,
        synced_at TEXT NOT NULL
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS ticket_todos (
        ticket_id TEXT NOT NULL,
        task_key TEXT NOT NULL,
        notion_page_id TEXT,
        notion_url TEXT,
        date_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (ticket_id, task_key)
      )
    `;
    await this.sql`
      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    this.schemaReady = true;
  }

  async getKvState(key: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT value FROM kv_state WHERE key = ${key} LIMIT 1
    `) as Array<{ value: string }>;
    return rows[0]?.value ?? null;
  }

  async saveKvState(key: string, value: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO kv_state (key, value, updated_at)
      VALUES (${key}, ${value}, ${new Date().toISOString()})
      ON CONFLICT(key) DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at
    `;
  }

  async getShopifyAdminToken(): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT value FROM kv_state WHERE key = 'shopify_admin_token' LIMIT 1
    `) as Array<{ value: string }>;
    return rows[0]?.value || null;
  }

  async saveShopifyAdminToken(token: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO kv_state (key, value, updated_at)
      VALUES ('shopify_admin_token', ${token}, ${new Date().toISOString()})
      ON CONFLICT(key) DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at
    `;
  }

  async getShopifySession(): Promise<StoredShopifySession | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT value FROM kv_state WHERE key = 'shopify_oauth_session' LIMIT 1
    `) as Array<{ value: string }>;
    if (!rows[0]?.value) return null;
    try {
      return JSON.parse(rows[0].value) as StoredShopifySession;
    } catch {
      return null;
    }
  }

  async saveShopifySession(session: StoredShopifySession): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO kv_state (key, value, updated_at)
      VALUES ('shopify_oauth_session', ${JSON.stringify(session)}, ${new Date().toISOString()})
      ON CONFLICT(key) DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at
    `;
  }

  async clearShopifySession(): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      DELETE FROM kv_state WHERE key = 'shopify_oauth_session'
    `;
  }

  async recordTicketAnalysis(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    decision: string;
    summary: string;
    issueCategory?: string | null;
  }): Promise<void> {
    await this.ensureSchema();
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    await this.sql`
      INSERT INTO processed_tickets (
        ticket_id, order_number, customer_email, decision,
        issue_category, summary, date_key, created_at, updated_at
      )
      VALUES (
        ${input.ticketId},
        ${input.orderNumber},
        ${input.customerEmail},
        ${input.decision},
        ${input.issueCategory ?? null},
        ${input.summary},
        ${dateKey},
        ${now},
        ${now}
      )
      ON CONFLICT(ticket_id) DO UPDATE SET
        order_number = COALESCE(EXCLUDED.order_number, processed_tickets.order_number),
        customer_email = COALESCE(EXCLUDED.customer_email, processed_tickets.customer_email),
        decision = EXCLUDED.decision,
        issue_category = COALESCE(EXCLUDED.issue_category, processed_tickets.issue_category),
        summary = EXCLUDED.summary,
        updated_at = EXCLUDED.updated_at
    `;
  }

  async getTicketNotionState(ticketId: string): Promise<{
    notionPageId: string | null;
    notionIssueUrl: string | null;
    emailDraftId: string | null;
    emailDraftUrl: string | null;
  }> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT notion_page_id, notion_issue_url, email_draft_id, email_draft_url
      FROM processed_tickets
      WHERE ticket_id = ${ticketId}
      LIMIT 1
    `) as Array<{
      notion_page_id: string | null;
      notion_issue_url: string | null;
      email_draft_id: string | null;
      email_draft_url: string | null;
    }>;

    const row = rows[0];
    return {
      notionPageId: row?.notion_page_id ?? null,
      notionIssueUrl: row?.notion_issue_url ?? null,
      emailDraftId: row?.email_draft_id ?? null,
      emailDraftUrl: row?.email_draft_url ?? null,
    };
  }

  async saveTicketNotionPage(
    ticketId: string,
    notionPageId: string,
    notionIssueUrl: string,
  ): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      UPDATE processed_tickets
      SET notion_page_id = ${notionPageId},
          notion_issue_url = ${notionIssueUrl},
          issue_logged_flag = 1,
          updated_at = ${new Date().toISOString()}
      WHERE ticket_id = ${ticketId}
    `;
  }

  async saveTicketEmailDraft(
    ticketId: string,
    draftId: string,
    draftUrl: string | null,
  ): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      UPDATE processed_tickets
      SET email_draft_id = ${draftId},
          email_draft_url = ${draftUrl},
          updated_at = ${new Date().toISOString()}
      WHERE ticket_id = ${ticketId}
    `;
  }

  async getTicketTodoUrl(ticketId: string, task: string): Promise<string | null> {
    await this.ensureSchema();
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    const rows = (await this.sql`
      SELECT notion_url FROM ticket_todos
      WHERE ticket_id = ${ticketId} AND task_key = ${taskKey}
      LIMIT 1
    `) as Array<{ notion_url: string | null }>;
    return rows[0]?.notion_url ?? null;
  }

  async saveTicketTodo(
    ticketId: string,
    task: string,
    notionPageId: string,
    notionUrl: string,
  ): Promise<void> {
    await this.ensureSchema();
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    await this.sql`
      INSERT INTO ticket_todos (
        ticket_id, task_key, notion_page_id, notion_url, date_key, created_at
      ) VALUES (${ticketId}, ${taskKey}, ${notionPageId}, ${notionUrl}, ${dateKey}, ${now})
      ON CONFLICT(ticket_id, task_key) DO UPDATE SET
        notion_page_id = EXCLUDED.notion_page_id,
        notion_url = EXCLUDED.notion_url,
        date_key = EXCLUDED.date_key,
        created_at = EXCLUDED.created_at
    `;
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
    await this.ensureSchema();
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const existing = (await this.sql`
      SELECT ticket_id FROM processed_tickets WHERE ticket_id = ${input.ticketId} LIMIT 1
    `) as Array<{ ticket_id: string }>;

    const resolvedFlag = input.resolved ? 1 : 0;
    const whFlag = input.warehouseKnocked ? 1 : 0;
    const issueFlag = input.issueLogged ? 1 : 0;

    if (existing.length === 0) {
      await this.sql`
        INSERT INTO processed_tickets (
          ticket_id, order_number, customer_email, decision,
          resolved_flag, warehouse_knocked_flag, issue_logged_flag,
          notion_issue_url, notion_page_id, issue_category,
          date_key, created_at, updated_at
        ) VALUES (
          ${input.ticketId},
          ${input.orderNumber ?? null},
          ${input.customerEmail ?? null},
          ${input.warehouseKnocked ? "knock_warehouse" : "resolve"},
          ${resolvedFlag},
          ${whFlag},
          ${issueFlag},
          ${input.notionIssueUrl ?? null},
          ${input.notionPageId ?? null},
          ${input.issueCategory ?? null},
          ${dateKey},
          ${now},
          ${now}
        )
      `;
      return;
    }

    await this.sql`
      UPDATE processed_tickets SET
        order_number = COALESCE(${input.orderNumber ?? null}, order_number),
        customer_email = COALESCE(${input.customerEmail ?? null}, customer_email),
        resolved_flag = GREATEST(resolved_flag, ${resolvedFlag}),
        warehouse_knocked_flag = GREATEST(warehouse_knocked_flag, ${whFlag}),
        issue_logged_flag = GREATEST(issue_logged_flag, ${issueFlag}),
        notion_issue_url = COALESCE(${input.notionIssueUrl ?? null}, notion_issue_url),
        notion_page_id = COALESCE(${input.notionPageId ?? null}, notion_page_id),
        issue_category = COALESCE(${input.issueCategory ?? null}, issue_category),
        updated_at = ${now}
      WHERE ticket_id = ${input.ticketId}
    `;
  }

  async recordTicketProducts(input: {
    ticketId: string;
    products: Array<{ title: string; sku: string | null }>;
    orderValue: number;
    issueCategory: string | null;
  }): Promise<ProductAnalyticsRow[]> {
    await this.ensureSchema();
    const dateKey = getTodayDateString();
    const unique = new Map<string, string | null>();
    for (const item of input.products) {
      const name = item.title.trim() || "General / Unknown Product";
      if (!unique.has(name)) {
        unique.set(name, item.sku);
      }
    }
    if (unique.size === 0) {
      unique.set("General / Unknown Product", null);
    }

    const perProductValue =
      unique.size > 0 ? Number((input.orderValue / unique.size).toFixed(2)) : 0;

    for (const [productName, sku] of unique.entries()) {
      await this.sql`
        INSERT INTO ticket_products (
          ticket_id, product_name, sku, order_value, issue_category, date_key
        ) VALUES (
          ${input.ticketId},
          ${productName},
          ${sku ?? null},
          ${perProductValue},
          ${input.issueCategory},
          ${dateKey}
        )
        ON CONFLICT(ticket_id, product_name) DO UPDATE SET
          sku = COALESCE(EXCLUDED.sku, ticket_products.sku),
          order_value = EXCLUDED.order_value,
          issue_category = COALESCE(EXCLUDED.issue_category, ticket_products.issue_category)
      `;
    }

    const all = await this.getAllProductAnalytics();
    return all.filter((row) => unique.has(row.productName));
  }

  async getAllProductAnalytics(): Promise<ProductAnalyticsRow[]> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT
        tp.product_name AS "productName",
        COALESCE(MAX(tp.sku), '') AS "sku",
        COUNT(DISTINCT tp.ticket_id)::int AS "totalTickets",
        COALESCE(SUM(CASE WHEN pt.decision = 'resolve' OR pt.resolved_flag = 1 THEN 1 ELSE 0 END), 0)::int AS "resolved",
        COALESCE(SUM(CASE WHEN pt.decision = 'knock_warehouse' OR pt.warehouse_knocked_flag = 1 THEN 1 ELSE 0 END), 0)::int AS "warehouseKnocked",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Packaging' THEN 1 ELSE 0 END), 0)::int AS "packagingIssues",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Delivery' THEN 1 ELSE 0 END), 0)::int AS "deliveryIssues",
        COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) IN ('Damaged', 'Wrong Item', 'Missing Item') THEN 1 ELSE 0 END), 0)::int AS "damagedWrongMissing",
        ROUND(COALESCE(SUM(tp.order_value), 0)::numeric, 2)::float8 AS "affectedRevenue",
        MAX(tp.date_key) AS "lastTicketDate",
        pnp.notion_page_id AS "notionPageId"
      FROM ticket_products tp
      LEFT JOIN processed_tickets pt ON pt.ticket_id = tp.ticket_id
      LEFT JOIN product_notion_pages pnp ON pnp.product_name = tp.product_name
      GROUP BY tp.product_name, pnp.notion_page_id
      ORDER BY "totalTickets" DESC, "affectedRevenue" DESC
    `) as ProductAnalyticsRow[];
    return rows;
  }

  async saveProductNotionPageId(productName: string, notionPageId: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO product_notion_pages (product_name, notion_page_id, updated_at)
      VALUES (${productName}, ${notionPageId}, ${new Date().toISOString()})
      ON CONFLICT(product_name) DO UPDATE SET
        notion_page_id = EXCLUDED.notion_page_id,
        updated_at = EXCLUDED.updated_at
    `;
  }

  async getIssueCategoryCounts(): Promise<Array<{ category: string; count: number }>> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT
        COALESCE(issue_category, 'Resolved / Inquiry') AS category,
        COUNT(*)::int AS count
      FROM processed_tickets
      GROUP BY COALESCE(issue_category, 'Resolved / Inquiry')
      ORDER BY count DESC
    `) as Array<{ category: string; count: number }>;
    return rows;
  }

  async hasProcessedEmail(messageId: string): Promise<boolean> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT message_id FROM processed_emails WHERE message_id = ${messageId} LIMIT 1
    `) as Array<{ message_id: string }>;
    return rows.length > 0;
  }

  async markEmailProcessed(input: {
    messageId: string;
    provider: string;
    sender: string;
    subject: string;
    todosCreated: number;
  }): Promise<void> {
    await this.ensureSchema();
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    await this.sql`
      INSERT INTO processed_emails (
        message_id, provider, sender, subject, todos_created, date_key, processed_at
      ) VALUES (
        ${input.messageId}, ${input.provider}, ${input.sender}, ${input.subject},
        ${input.todosCreated}, ${dateKey}, ${now}
      )
      ON CONFLICT(message_id) DO UPDATE SET
        provider = EXCLUDED.provider,
        sender = EXCLUDED.sender,
        subject = EXCLUDED.subject,
        todos_created = EXCLUDED.todos_created,
        date_key = EXCLUDED.date_key,
        processed_at = EXCLUDED.processed_at
    `;
  }

  async getDailyMetrics(dateKey = getTodayDateString()): Promise<DailyMetrics> {
    await this.ensureSchema();
    const [ticketStats, emailStats, ticketTodoStats] = await Promise.all([
      this.sql`
        SELECT
          COUNT(*)::int AS "ticketsAnalyzed",
          COALESCE(SUM(CASE WHEN decision = 'resolve' OR resolved_flag = 1 THEN 1 ELSE 0 END), 0)::int AS "autoDraftedResolved",
          COALESCE(SUM(warehouse_knocked_flag), 0)::int AS "warehouseKnocked",
          COALESCE(SUM(issue_logged_flag), 0)::int AS "issuesLogged"
        FROM processed_tickets
        WHERE date_key = ${dateKey}
      `,
      this.sql`
        SELECT
          COUNT(*)::int AS "emailsScanned",
          COALESCE(SUM(todos_created), 0)::int AS "todosCreated"
        FROM processed_emails
        WHERE date_key = ${dateKey}
      `,
      this.sql`
        SELECT COUNT(*)::int AS "ticketTodosCreated"
        FROM ticket_todos
        WHERE date_key = ${dateKey}
      `,
    ]);

    const t = (ticketStats[0] ?? {}) as Record<string, number>;
    const e = (emailStats[0] ?? {}) as Record<string, number>;
    const tt = (ticketTodoStats[0] ?? {}) as Record<string, number>;

    return {
      date: dateKey,
      ticketsAnalyzed: Number(t.ticketsAnalyzed ?? 0),
      autoDraftedResolved: Number(t.autoDraftedResolved ?? 0),
      warehouseKnocked: Number(t.warehouseKnocked ?? 0),
      issuesLogged: Number(t.issuesLogged ?? 0),
      emailsScanned: Number(e.emailsScanned ?? 0),
      todosCreated: Number(e.todosCreated ?? 0) + Number(tt.ticketTodosCreated ?? 0),
    };
  }

  async getDailyTicketSummaries(dateKey = getTodayDateString()): Promise<string[]> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT ticket_id, order_number, decision, summary
      FROM processed_tickets
      WHERE date_key = ${dateKey}
      ORDER BY updated_at DESC
      LIMIT 50
    `) as Array<{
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

  async getDailyNotionPageId(dateKey: string): Promise<string | null> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT notion_page_id FROM daily_records WHERE date_key = ${dateKey} LIMIT 1
    `) as Array<{ notion_page_id: string | null }>;
    return rows[0]?.notion_page_id ?? null;
  }

  async saveDailyNotionPageId(dateKey: string, notionPageId: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO daily_records (date_key, notion_page_id, synced_at)
      VALUES (${dateKey}, ${notionPageId}, ${new Date().toISOString()})
      ON CONFLICT(date_key) DO UPDATE SET
        notion_page_id = EXCLUDED.notion_page_id,
        synced_at = EXCLUDED.synced_at
    `;
  }

  async saveDailyReportSubpageId(dateKey: string, reportPageId: string): Promise<void> {
    await this.ensureSchema();
    await this.sql`
      INSERT INTO daily_records (date_key, notion_report_page_id, synced_at)
      VALUES (${dateKey}, ${reportPageId}, ${new Date().toISOString()})
      ON CONFLICT(date_key) DO UPDATE SET
        notion_report_page_id = EXCLUDED.notion_report_page_id,
        synced_at = EXCLUDED.synced_at
    `;
  }

  async getCustomerHistory(input: {
    customerEmail: string | null;
    orderNumber: string | null;
    currentTicketId: string;
  }): Promise<CustomerHistoryEntry[]> {
    await this.ensureSchema();
    const email = input.customerEmail?.trim().toLowerCase() || "";
    const orderRaw = input.orderNumber?.trim() || "";
    const orderClean = orderRaw.replace(/^#/, "");
    if (!email && !orderClean) return [];

    const rows = (await this.sql`
      SELECT ticket_id, order_number, customer_email, decision,
             resolved_flag, warehouse_knocked_flag, issue_category,
             summary, updated_at
      FROM processed_tickets
      WHERE (${email !== ""} AND LOWER(COALESCE(customer_email, '')) = ${email})
         OR (${orderClean !== ""} AND REPLACE(COALESCE(order_number, ''), '#', '') = ${orderClean})
         OR ticket_id = ${input.currentTicketId}
      ORDER BY updated_at DESC
      LIMIT 8
    `) as Array<{
      ticket_id: string;
      order_number: string | null;
      customer_email: string | null;
      decision: string;
      resolved_flag: number;
      warehouse_knocked_flag: number;
      issue_category: string | null;
      summary: string | null;
      updated_at: string;
    }>;

    return rows.map((r) => ({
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
