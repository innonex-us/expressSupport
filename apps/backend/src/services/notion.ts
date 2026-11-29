import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

function resolveNotionCli(): string | null {
  if (env.NOTION_CLI_PATH && fs.existsSync(env.NOTION_CLI_PATH)) {
    return env.NOTION_CLI_PATH;
  }
  const localBin = path.join(os.homedir(), ".local", "bin", "ntn");
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return null;
}

async function runNotionCliApi(
  cliPath: string,
  method: "POST" | "PATCH",
  apiPath: string,
  body: unknown,
): Promise<{ id: string; url?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      cliPath,
      ["api", "-X", method, apiPath, "--data", "@-"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `ntn api ${method} ${apiPath} failed (code ${code}): ${stderr || stdout}`,
          ),
        );
        return;
      }
      try {
        resolve(JSON.parse(stdout) as { id: string; url?: string });
      } catch {
        reject(new Error(`Invalid JSON from ntn api: ${stdout.slice(0, 300)}`));
      }
    });

    child.stdin.write(JSON.stringify(body));
    child.stdin.end();
  });
}

export class NotionService {
  private client: Client | null;
  private cliPath: string | null;

  constructor() {
    this.client = env.NOTION_TOKEN ? new Client({ auth: env.NOTION_TOKEN }) : null;
    this.cliPath = resolveNotionCli();
  }

  isConfigured(): boolean {
    return Boolean(this.client || this.cliPath);
  }

  private async createPage(
    databaseId: string,
    properties: Record<string, unknown>,
  ): Promise<{ id: string; url: string }> {
    if (this.client) {
      const page = await this.client.pages.create({
        parent: { database_id: databaseId },
        properties: properties as Parameters<Client["pages"]["create"]>[0]["properties"],
      });
      return {
        id: page.id,
        url:
          "url" in page
            ? page.url
            : `https://www.notion.so/${page.id.replace(/-/g, "")}`,
      };
    }

    if (this.cliPath) {
      const page = await runNotionCliApi(this.cliPath, "POST", "/v1/pages", {
        parent: { database_id: databaseId },
        properties,
      });
      return {
        id: page.id,
        url:
          page.url ?? `https://www.notion.so/${page.id.replace(/-/g, "")}`,
      };
    }

    throw new Error(
      "Notion is not configured. Set NOTION_TOKEN or log in with the `ntn` CLI.",
    );
  }

  private async updatePage(
    pageId: string,
    properties: Record<string, unknown>,
  ): Promise<{ id: string; url: string }> {
    if (this.client) {
      const updated = await this.client.pages.update({
        page_id: pageId,
        properties: properties as Parameters<Client["pages"]["update"]>[0]["properties"],
      });
      return {
        id: updated.id,
        url:
          "url" in updated
            ? updated.url
            : `https://www.notion.so/${updated.id.replace(/-/g, "")}`,
      };
    }

    if (this.cliPath) {
      const updated = await runNotionCliApi(
        this.cliPath,
        "PATCH",
        `/v1/pages/${pageId}`,
        { properties },
      );
      return {
        id: updated.id,
        url:
          updated.url ??
          `https://www.notion.so/${updated.id.replace(/-/g, "")}`,
      };
    }

    throw new Error(
      "Notion is not configured. Set NOTION_TOKEN or log in with the `ntn` CLI.",
    );
  }

  async createOrderIssue(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    issue: TicketIssueDetails;
    status?: "New" | "Warehouse Knocked" | "Resolved";
  }): Promise<{ id: string; url: string }> {
    const today = new Date().toISOString().slice(0, 10);
    const title = `Ticket #${input.ticketId} — ${input.issue.category}${
      input.orderNumber ? ` (${input.orderNumber})` : ""
    }`;

    return this.createPage(env.NOTION_ISSUES_DB_ID, {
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
    });
  }

  async createTodo(
    todo: EmailTodoItem,
    source: "Email" | "Zendesk" | "Manual" = "Email",
  ): Promise<{ id: string; url: string }> {
    return this.createPage(env.NOTION_TODOS_DB_ID, {
      Task: { title: richText(todo.task) },
      Source: { select: { name: source } },
      Priority: { select: { name: todo.priority } },
      Status: { status: { name: "To Do" } },
      ...(todo.dueDate ? { "Due Date": { date: { start: todo.dueDate } } } : {}),
      Reference: { rich_text: richText(todo.reference) },
      Notes: { rich_text: richText(todo.notes) },
    });
  }

  async upsertDailyRecord(
    metrics: DailyMetrics,
    summary: string,
    existingPageId: string | null,
  ): Promise<{ id: string; url: string }> {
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
      return this.updatePage(existingPageId, properties);
    }

    return this.createPage(env.NOTION_DAILY_RECORDS_DB_ID, properties);
  }
}
