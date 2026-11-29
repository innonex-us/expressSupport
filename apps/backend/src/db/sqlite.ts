import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DailyMetrics } from "@express-supports/shared";
import { env } from "../config/env.js";

function getTodayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

export class SupportStore {
  private db: DatabaseSync;

  constructor(dbPath = env.SQLITE_PATH) {
    const resolved = path.resolve(process.cwd(), dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.migrate();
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
        summary TEXT,
        date_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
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
        synced_at TEXT NOT NULL
      );
    `);
  }

  recordTicketAnalysis(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    decision: string;
    summary: string;
  }): void {
    const now = new Date().toISOString();
    const dateKey = now.slice(0, 10);
    const stmt = this.db.prepare(`
      INSERT INTO processed_tickets (
        ticket_id, order_number, customer_email, decision,
        summary, date_key, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticket_id) DO UPDATE SET
        order_number = COALESCE(excluded.order_number, processed_tickets.order_number),
        customer_email = COALESCE(excluded.customer_email, processed_tickets.customer_email),
        decision = excluded.decision,
        summary = excluded.summary,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      input.ticketId,
      input.orderNumber,
      input.customerEmail,
      input.decision,
      input.summary,
      dateKey,
      now,
      now,
    );
  }

  recordTicketExecution(input: {
    ticketId: string;
    orderNumber?: string | null;
    customerEmail?: string | null;
    resolved?: boolean;
    warehouseKnocked?: boolean;
    issueLogged?: boolean;
    notionIssueUrl?: string | null;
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
            notion_issue_url, date_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        now,
        input.ticketId,
      );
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

    return {
      date: dateKey,
      ticketsAnalyzed: Number(ticketStats?.ticketsAnalyzed ?? 0),
      autoDraftedResolved: Number(ticketStats?.autoDraftedResolved ?? 0),
      warehouseKnocked: Number(ticketStats?.warehouseKnocked ?? 0),
      issuesLogged: Number(ticketStats?.issuesLogged ?? 0),
      emailsScanned: Number(emailStats?.emailsScanned ?? 0),
      todosCreated: Number(emailStats?.todosCreated ?? 0),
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
        `INSERT OR REPLACE INTO daily_records (date_key, notion_page_id, synced_at)
         VALUES (?, ?, ?)`,
      )
      .run(dateKey, notionPageId, new Date().toISOString());
  }
}
