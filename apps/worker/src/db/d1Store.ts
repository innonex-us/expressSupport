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

export class D1SupportStore {
  constructor(private readonly db: D1Database) {}

  async getShopifyAdminToken(): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM kv_state WHERE key = ?")
      .bind("shopify_admin_token")
      .first<{ value: string }>();
    return row?.value || null;
  }

  async saveShopifyAdminToken(token: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .bind("shopify_admin_token", token, new Date().toISOString())
      .run();
  }

  async getShopifySession(): Promise<StoredShopifySession | null> {
    const row = await this.db
      .prepare("SELECT value FROM kv_state WHERE key = ?")
      .bind("shopify_oauth_session")
      .first<{ value: string }>();
    if (!row?.value) return null;
    try {
      return JSON.parse(row.value) as StoredShopifySession;
    } catch {
      return null;
    }
  }

  async saveShopifySession(session: StoredShopifySession): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .bind("shopify_oauth_session", JSON.stringify(session), new Date().toISOString())
      .run();
  }

  async clearShopifySession(): Promise<void> {
    await this.db
      .prepare("DELETE FROM kv_state WHERE key = ?")
      .bind("shopify_oauth_session")
      .run();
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
    await this.db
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
      .bind(
        input.ticketId,
        input.orderNumber,
        input.customerEmail,
        input.decision,
        input.issueCategory ?? null,
        input.summary,
        dateKey,
        now,
        now,
      )
      .run();
  }

  async getTicketNotionState(ticketId: string): Promise<{
    notionPageId: string | null;
    notionIssueUrl: string | null;
    emailDraftId: string | null;
    emailDraftUrl: string | null;
  }> {
    const row = await this.db
      .prepare(
        "SELECT notion_page_id, notion_issue_url, email_draft_id, email_draft_url FROM processed_tickets WHERE ticket_id = ?",
      )
      .bind(ticketId)
      .first<{
        notion_page_id: string | null;
        notion_issue_url: string | null;
        email_draft_id: string | null;
        email_draft_url: string | null;
      }>();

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
    await this.db
      .prepare(
        `UPDATE processed_tickets
         SET notion_page_id = ?, notion_issue_url = ?, issue_logged_flag = 1, updated_at = ?
         WHERE ticket_id = ?`,
      )
      .bind(notionPageId, notionIssueUrl, new Date().toISOString(), ticketId)
      .run();
  }

  async saveTicketEmailDraft(
    ticketId: string,
    draftId: string,
    draftUrl: string | null,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE processed_tickets
         SET email_draft_id = ?, email_draft_url = ?, updated_at = ?
         WHERE ticket_id = ?`,
      )
      .bind(draftId, draftUrl, new Date().toISOString(), ticketId)
      .run();
  }

  async getTicketTodoUrl(ticketId: string, task: string): Promise<string | null> {
    const taskKey = task.trim().toLowerCase().slice(0, 160);
    const row = await this.db
      .prepare("SELECT notion_url FROM ticket_todos WHERE ticket_id = ? AND task_key = ?")
      .bind(ticketId, taskKey)
      .first<{ notion_url: string | null }>();
    return row?.notion_url ?? null;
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
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO ticket_todos (
          ticket_id, task_key, notion_page_id, notion_url, date_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(ticketId, taskKey, notionPageId, notionUrl, dateKey, now)
      .run();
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
    const existing = await this.db
      .prepare("SELECT ticket_id FROM processed_tickets WHERE ticket_id = ?")
      .bind(input.ticketId)
      .first();

    if (!existing) {
      await this.db
        .prepare(
          `INSERT INTO processed_tickets (
            ticket_id, order_number, customer_email, decision,
            resolved_flag, warehouse_knocked_flag, issue_logged_flag,
            notion_issue_url, notion_page_id, issue_category,
            date_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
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
        )
        .run();
      return;
    }

    await this.db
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
      .bind(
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
      )
      .run();
  }

  async recordTicketProducts(input: {
    ticketId: string;
    products: Array<{ title: string; sku: string | null }>;
    orderValue: number;
    issueCategory: string | null;
  }): Promise<ProductAnalyticsRow[]> {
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

    const stmts = Array.from(unique.entries()).map(([productName, sku]) =>
      this.db
        .prepare(
          `INSERT INTO ticket_products (
            ticket_id, product_name, sku, order_value, issue_category, date_key
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(ticket_id, product_name) DO UPDATE SET
            sku = COALESCE(excluded.sku, ticket_products.sku),
            order_value = excluded.order_value,
            issue_category = COALESCE(excluded.issue_category, ticket_products.issue_category)`,
        )
        .bind(
          input.ticketId,
          productName,
          sku ?? null,
          perProductValue,
          input.issueCategory,
          dateKey,
        ),
    );
    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }

    const all = await this.getAllProductAnalytics();
    return all.filter((row) => unique.has(row.productName));
  }

  async getAllProductAnalytics(): Promise<ProductAnalyticsRow[]> {
    const res = await this.db
      .prepare(
        `SELECT
          tp.product_name AS productName,
          COALESCE(MAX(tp.sku), '') AS sku,
          COUNT(DISTINCT tp.ticket_id) AS totalTickets,
          COALESCE(SUM(CASE WHEN pt.decision = 'resolve' OR pt.resolved_flag = 1 THEN 1 ELSE 0 END), 0) AS resolved,
          COALESCE(SUM(CASE WHEN pt.decision = 'knock_warehouse' OR pt.warehouse_knocked_flag = 1 THEN 1 ELSE 0 END), 0) AS warehouseKnocked,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Packaging' THEN 1 ELSE 0 END), 0) AS packagingIssues,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) = 'Delivery' THEN 1 ELSE 0 END), 0) AS deliveryIssues,
          COALESCE(SUM(CASE WHEN COALESCE(tp.issue_category, pt.issue_category) IN ('Damaged', 'Wrong Item', 'Missing Item') THEN 1 ELSE 0 END), 0) AS damagedWrongMissing,
          ROUND(COALESCE(SUM(tp.order_value), 0), 2) AS affectedRevenue,
          MAX(tp.date_key) AS lastTicketDate,
          pnp.notion_page_id AS notionPageId
        FROM ticket_products tp
        LEFT JOIN processed_tickets pt ON pt.ticket_id = tp.ticket_id
        LEFT JOIN product_notion_pages pnp ON pnp.product_name = tp.product_name
        GROUP BY tp.product_name
        ORDER BY totalTickets DESC, affectedRevenue DESC`,
      )
      .all<ProductAnalyticsRow>();
    return res.results ?? [];
  }

  async saveProductNotionPageId(productName: string, notionPageId: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO product_notion_pages (product_name, notion_page_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(product_name) DO UPDATE SET
           notion_page_id = excluded.notion_page_id,
           updated_at = excluded.updated_at`,
      )
      .bind(productName, notionPageId, new Date().toISOString())
      .run();
  }

  async getIssueCategoryCounts(): Promise<Array<{ category: string; count: number }>> {
    const res = await this.db
      .prepare(
        `SELECT
          COALESCE(issue_category, 'Resolved / Inquiry') AS category,
          COUNT(*) AS count
         FROM processed_tickets
         GROUP BY COALESCE(issue_category, 'Resolved / Inquiry')
         ORDER BY count DESC`,
      )
      .all<{ category: string; count: number }>();
    return res.results ?? [];
  }

  async hasProcessedEmail(messageId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT message_id FROM processed_emails WHERE message_id = ?")
      .bind(messageId)
      .first();
    return Boolean(row);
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
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO processed_emails (
          message_id, provider, sender, subject, todos_created, date_key, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.messageId,
        input.provider,
        input.sender,
        input.subject,
        input.todosCreated,
        dateKey,
        now,
      )
      .run();
  }

  async getDailyMetrics(dateKey = getTodayDateString()): Promise<DailyMetrics> {
    const [ticketStats, emailStats, ticketTodoStats] = await Promise.all([
      this.db
        .prepare(
          `SELECT
            COUNT(*) AS ticketsAnalyzed,
            COALESCE(SUM(CASE WHEN decision = 'resolve' OR resolved_flag = 1 THEN 1 ELSE 0 END), 0) AS autoDraftedResolved,
            COALESCE(SUM(warehouse_knocked_flag), 0) AS warehouseKnocked,
            COALESCE(SUM(issue_logged_flag), 0) AS issuesLogged
          FROM processed_tickets
          WHERE date_key = ?`,
        )
        .bind(dateKey)
        .first<Record<string, number>>(),
      this.db
        .prepare(
          `SELECT
            COUNT(*) AS emailsScanned,
            COALESCE(SUM(todos_created), 0) AS todosCreated
          FROM processed_emails
          WHERE date_key = ?`,
        )
        .bind(dateKey)
        .first<Record<string, number>>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS ticketTodosCreated
           FROM ticket_todos
           WHERE date_key = ?`,
        )
        .bind(dateKey)
        .first<Record<string, number>>(),
    ]);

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

  async getDailyTicketSummaries(dateKey = getTodayDateString()): Promise<string[]> {
    const res = await this.db
      .prepare(
        `SELECT ticket_id, order_number, decision, summary
         FROM processed_tickets
         WHERE date_key = ?
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
      .bind(dateKey)
      .all<{
        ticket_id: string;
        order_number: string | null;
        decision: string;
        summary: string | null;
      }>();

    return (res.results ?? []).map(
      (r) =>
        `Ticket #${r.ticket_id} (Order ${r.order_number ?? "N/A"}) [${r.decision}]: ${r.summary ?? "No summary"}`,
    );
  }

  async getDailyNotionPageId(dateKey: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT notion_page_id FROM daily_records WHERE date_key = ?")
      .bind(dateKey)
      .first<{ notion_page_id: string | null }>();
    return row?.notion_page_id ?? null;
  }

  async saveDailyNotionPageId(dateKey: string, notionPageId: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO daily_records (date_key, notion_page_id, synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT(date_key) DO UPDATE SET
           notion_page_id = excluded.notion_page_id,
           synced_at = excluded.synced_at`,
      )
      .bind(dateKey, notionPageId, new Date().toISOString())
      .run();
  }

  async saveDailyReportSubpageId(dateKey: string, reportPageId: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO daily_records (date_key, notion_report_page_id, synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT(date_key) DO UPDATE SET
           notion_report_page_id = excluded.notion_report_page_id,
           synced_at = excluded.synced_at`,
      )
      .bind(dateKey, reportPageId, new Date().toISOString())
      .run();
  }
}
