import { Client } from "@notionhq/client";
import type {
  DailyMetrics,
  EmailTodoItem,
  TicketIssueDetails,
} from "@express-supports/shared";
import { env } from "../config/env.js";

function richText(content: string) {
  return [{ text: { content: content.slice(0, 1900) } }];
}

export class NotionService {
  private client: Client | null;

  constructor() {
    this.client = env.NOTION_TOKEN ? new Client({ auth: env.NOTION_TOKEN }) : null;
  }

  isConfigured(): boolean {
    return Boolean(this.client);
  }

  private assertClient(): Client {
    if (!this.client) {
      throw new Error(
        "NOTION_TOKEN is not configured. Create an internal Notion integration and share ExpressSupports HQ with it.",
      );
    }
    return this.client;
  }

  async createOrderIssue(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    issue: TicketIssueDetails;
    status?: "New" | "Warehouse Knocked" | "Resolved";
  }): Promise<{ id: string; url: string }> {
    const notion = this.assertClient();
    const today = new Date().toISOString().slice(0, 10);
    const title = `Ticket #${input.ticketId} — ${input.issue.category}${
      input.orderNumber ? ` (${input.orderNumber})` : ""
    }`;

    const page = await notion.pages.create({
      parent: { database_id: env.NOTION_ISSUES_DB_ID },
      properties: {
        Title: { title: richText(title) },
        "Ticket Number": { rich_text: richText(input.ticketId) },
        "Order Number": { rich_text: richText(input.orderNumber ?? "Unknown") },
        ...(input.customerEmail
          ? { "Customer Email": { email: input.customerEmail } }
          : {}),
        "Issue Category": { select: { name: input.issue.category } },
        Reason: { rich_text: richText(input.issue.reason) },
        Priority: { select: { name: input.issue.priority } },
        Status: { status: { name: input.status ?? "Warehouse Knocked" } },
        "Reported At": { date: { start: today } },
      },
    });

    return {
      id: page.id,
      url: "url" in page ? page.url : `https://www.notion.so/${page.id.replace(/-/g, "")}`,
    };
  }

  async createTodo(
    todo: EmailTodoItem,
    source: "Email" | "Zendesk" | "Manual" = "Email",
  ): Promise<{ id: string; url: string }> {
    const notion = this.assertClient();
    const page = await notion.pages.create({
      parent: { database_id: env.NOTION_TODOS_DB_ID },
      properties: {
        Task: { title: richText(todo.task) },
        Source: { select: { name: source } },
        Priority: { select: { name: todo.priority } },
        Status: { status: { name: "To Do" } },
        ...(todo.dueDate ? { "Due Date": { date: { start: todo.dueDate } } } : {}),
        Reference: { rich_text: richText(todo.reference) },
        Notes: { rich_text: richText(todo.notes) },
      },
    });

    return {
      id: page.id,
      url: "url" in page ? page.url : `https://www.notion.so/${page.id.replace(/-/g, "")}`,
    };
  }

  async upsertDailyRecord(
    metrics: DailyMetrics,
    summary: string,
    existingPageId: string | null,
  ): Promise<{ id: string; url: string }> {
    const notion = this.assertClient();
    const properties = {
      "Date Label": { title: richText(metrics.date) },
      "Record Date": { date: { start: metrics.date } },
      "Tickets Analyzed": { number: metrics.ticketsAnalyzed },
      "Auto-Drafted Resolved": { number: metrics.autoDraftedResolved },
      "Warehouse Knocked": { number: metrics.warehouseKnocked },
      "Issues Logged": { number: metrics.issuesLogged },
      "Emails Scanned": { number: metrics.emailsScanned },
      "Todos Created": { number: metrics.todosCreated },
      Summary: { rich_text: richText(summary) },
    };

    if (existingPageId) {
      const updated = await notion.pages.update({
        page_id: existingPageId,
        properties,
      });
      return {
        id: updated.id,
        url:
          "url" in updated
            ? updated.url
            : `https://www.notion.so/${updated.id.replace(/-/g, "")}`,
      };
    }

    const created = await notion.pages.create({
      parent: { database_id: env.NOTION_DAILY_RECORDS_DB_ID },
      properties,
    });
    return {
      id: created.id,
      url:
        "url" in created
          ? created.url
          : `https://www.notion.so/${created.id.replace(/-/g, "")}`,
    };
  }
}
