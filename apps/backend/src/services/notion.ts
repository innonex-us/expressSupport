import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@notionhq/client";
import type {
  DailyMetrics,
  EmailTodoItem,
  ShopifyOrderSummary,
  TicketIssueDetails,
} from "@express-supports/shared";
import { env } from "../config/env.js";
import type { ProductAnalyticsRow } from "../db/sqlite.js";

function richText(content: string) {
  return [{ text: { content: content.slice(0, 1900) } }];
}

function sanitizeSelectOption(value: string): string {
  return value.replace(/,/g, " ").replace(/\s+/g, " ").trim().slice(0, 95) || "General / Unknown";
}

// ---------------------------------------------------------------------------
// Stock & delivery formatting helpers
// ---------------------------------------------------------------------------

/**
 * Returns a compact stock summary string for all line items in the order.
 * e.g. "Jacket (HKP-BLK-XL): CLWCA-Ecom 0 avail, 0 on hand; Online Store: Yes"
 */
function formatStockSummary(order: ShopifyOrderSummary | null): string {
  if (!order) return "";
  const parts = order.lineItems
    .filter((i) => i.stock)
    .map((i) => {
      const s = i.stock!;
      const avail = s.available ?? 0;
      const onHand = s.onHand ?? 0;
      const online = s.onlineStorePublished ? "Yes" : "No";
      const name = i.variantTitle
        ? `${i.title} (${i.variantTitle})`
        : i.title;
      return `${name}: ${s.locationName} ${avail} avail, ${onHand} on hand; Online Store: ${online}`;
    });
  return parts.join(" | ").slice(0, 1900);
}

/**
 * Returns a one-line delivery info string.
 * e.g. "Ground Advantage · WOOD RIDGE, NJ, US · Aug 13 2026 · Shipping Label Created … · USPS: 9234690418…"
 */
function formatDeliveryInfo(order: ShopifyOrderSummary | null): string {
  if (!order?.delivery) return "";
  const d = order.delivery;
  const parts: string[] = [];

  if (d.shippingMethod) parts.push(d.shippingMethod);

  const f0 = d.fulfillments?.[0];
  if (f0?.latestEvent) {
    const ev = f0.latestEvent;
    if (ev.location) parts.push(ev.location);
    if (ev.happenedAt) {
      try {
        parts.push(
          new Date(ev.happenedAt).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          }),
        );
      } catch {
        parts.push(ev.happenedAt);
      }
    }
    if (ev.message) parts.push(ev.message);
  }

  if (f0?.tracking?.length) {
    const t = f0.tracking[0];
    if (t.company && t.number) parts.push(`${t.company}: ${t.number}`);
  }

  return parts.join(" · ").slice(0, 1900);
}

/**
 * Maps order delivery state to one of the allowed Notion select values:
 * DELIVERED | IN TRANSIT | CONFIRMED | OUT FOR DELIVERY |
 * ATTEMPTED DELIVERY | UNFULFILLED | UNKNOWN
 */
function normalizeDeliveryStatus(order: ShopifyOrderSummary | null): string {
  if (!order) return "UNKNOWN";
  const f0 = order.delivery?.fulfillments?.[0];
  const raw = (f0?.displayStatus ?? order.fulfillmentStatus ?? "").toUpperCase();

  if (raw.includes("DELIVERED") && !raw.includes("ATTEMPT")) return "DELIVERED";
  if (raw.includes("OUT_FOR_DELIVERY") || raw.includes("OUT FOR DELIVERY"))
    return "OUT FOR DELIVERY";
  if (raw.includes("ATTEMPTED")) return "ATTEMPTED DELIVERY";
  if (
    raw.includes("IN_TRANSIT") ||
    raw.includes("IN TRANSIT") ||
    raw.includes("PICKED_UP") ||
    raw.includes("PICKED UP")
  )
    return "IN TRANSIT";
  if (
    raw.includes("CONFIRMED") ||
    raw.includes("LABEL_PRINTED") ||
    raw.includes("LABEL PRINTED") ||
    raw.includes("LABEL_PURCHASED") ||
    raw.includes("AWAITING")
  )
    return "CONFIRMED";
  if (
    raw.includes("UNFULFILLED") ||
    raw === "" ||
    raw === "PENDING"
  )
    return "UNFULFILLED";
  return "UNKNOWN";
}

// ---------------------------------------------------------------------------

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

export type FollowupOption =
  | "Needs Warehouse"
  | "Follow Up Today"
  | "Waiting Customer"
  | "Completed"
  | "None";

export type TrackerStatusOption =
  | "New"
  | "Warehouse Knocked"
  | "In Review"
  | "Resolved";

const REPORT_COVER_URL =
  "https://www.notion.so/images/page-cover/gradients_2.png";

interface PageStyleOptions {
  iconEmoji?: string;
  coverUrl?: string;
}

function followupIcon(
  followup: FollowupOption,
  status: TrackerStatusOption,
): string {
  if (status === "Resolved" || followup === "Completed") return "✅";
  if (followup === "Needs Warehouse") return "🏭";
  if (followup === "Follow Up Today") return "🚨";
  if (followup === "Waiting Customer") return "⏳";
  return "📦";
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
    parent: { database_id: string } | { page_id: string },
    properties: Record<string, unknown>,
    children?: unknown[],
    style?: PageStyleOptions,
  ): Promise<{ id: string; url: string }> {
    const iconPayload = style?.iconEmoji
      ? ({ type: "emoji", emoji: style.iconEmoji } as const)
      : undefined;
    const coverPayload = style?.coverUrl
      ? ({ type: "external", external: { url: style.coverUrl } } as const)
      : undefined;

    if (this.client) {
      const page = await this.client.pages.create({
        parent,
        properties: properties as Parameters<Client["pages"]["create"]>[0]["properties"],
        ...(iconPayload
          ? { icon: iconPayload as Parameters<Client["pages"]["create"]>[0]["icon"] }
          : {}),
        ...(coverPayload
          ? { cover: coverPayload as Parameters<Client["pages"]["create"]>[0]["cover"] }
          : {}),
        ...(children ? { children: children as Parameters<Client["pages"]["create"]>[0]["children"] } : {}),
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
        parent,
        properties,
        ...(iconPayload ? { icon: iconPayload } : {}),
        ...(coverPayload ? { cover: coverPayload } : {}),
        ...(children ? { children } : {}),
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
    style?: PageStyleOptions,
  ): Promise<{ id: string; url: string }> {
    const iconPayload = style?.iconEmoji
      ? ({ type: "emoji", emoji: style.iconEmoji } as const)
      : undefined;

    if (this.client) {
      const updated = await this.client.pages.update({
        page_id: pageId,
        properties: properties as Parameters<Client["pages"]["update"]>[0]["properties"],
        ...(iconPayload
          ? { icon: iconPayload as Parameters<Client["pages"]["update"]>[0]["icon"] }
          : {}),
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
        {
          properties,
          ...(iconPayload ? { icon: iconPayload } : {}),
        },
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

  async upsertCustomerFollowup(input: {
    existingPageId: string | null;
    name: string;
    followup: FollowupOption;
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    issue: TicketIssueDetails;
    status: TrackerStatusOption;
    productName: string | null;
    sku: string | null;
    orderValue: number | null;
    order?: ShopifyOrderSummary | null;
  }): Promise<{ id: string; url: string }> {
    const nowIso = new Date().toISOString();
    const stockSummary = formatStockSummary(input.order ?? null);
    const deliveryInfo = formatDeliveryInfo(input.order ?? null);
    const deliveryStatus = normalizeDeliveryStatus(input.order ?? null);
    const iconEmoji = followupIcon(input.followup, input.status);

    const properties: Record<string, unknown> = {
      Name: { title: richText(input.name) },
      Followup: { select: { name: input.followup } },
      "Ticket Number": { rich_text: richText(input.ticketId) },
      "Order Number": { rich_text: richText(input.orderNumber ?? "Unknown") },
      ...(input.customerEmail
        ? { "Customer Email": { email: input.customerEmail } }
        : {}),
      "Issue Category": { select: { name: input.issue.category } },
      Reason: { rich_text: richText(input.issue.reason) },
      Priority: { select: { name: input.issue.priority } },
      Status: { status: { name: input.status } },
      Product: {
        select: {
          name: sanitizeSelectOption(input.productName || "General / Unknown"),
        },
      },
      SKU: { rich_text: richText(input.sku ?? "") },
      ...(input.orderValue !== null
        ? { "Order Value": { number: input.orderValue } }
        : {}),
      "Reported At": { date: { start: nowIso } },
      ...(stockSummary
        ? { "CLWCA-Ecom Stock": { rich_text: richText(stockSummary) } }
        : {}),
      "Delivery Status": { select: { name: deliveryStatus } },
      ...(deliveryInfo
        ? { "Delivery Info": { rich_text: richText(deliveryInfo) } }
        : {}),
    };

    if (input.existingPageId) {
      return this.updatePage(input.existingPageId, properties, { iconEmoji });
    }

    const caseChildren: unknown[] = [
      {
        type: "callout",
        callout: {
          icon: { type: "emoji", emoji: iconEmoji },
          color:
            input.followup === "Needs Warehouse"
              ? "orange_background"
              : "blue_background",
          rich_text: richText(
            `Ticket #${input.ticketId} · Order ${input.orderNumber ?? "Unknown"} · ${input.issue.category} (${input.issue.priority} Priority)`,
          ),
        },
      },
      {
        type: "heading_3",
        heading_3: { rich_text: richText("Reported Issue Summary") },
      },
      {
        type: "quote",
        quote: {
          rich_text: richText(input.issue.reason || "No detailed reason recorded."),
        },
      },
      ...(stockSummary || deliveryInfo
        ? [
            { type: "divider", divider: {} },
            {
              type: "callout",
              callout: {
                icon: { type: "emoji", emoji: "🚚" },
                color: "gray_background",
                rich_text: richText(
                  [
                    deliveryInfo ? `Carrier: ${deliveryInfo}` : "",
                    stockSummary ? `Stock: ${stockSummary}` : "",
                  ]
                    .filter(Boolean)
                    .join("\n"),
                ),
              },
            },
          ]
        : []),
    ];

    return this.createPage(
      { database_id: env.NOTION_ISSUES_DB_ID },
      properties,
      caseChildren,
      { iconEmoji },
    );
  }

  async upsertProductAnalytics(
    row: ProductAnalyticsRow,
    order?: ShopifyOrderSummary | null,
  ): Promise<{ id: string; url: string }> {
    // Find the line item matching this product's SKU (or first item if no SKU match)
    const matchingItem = order?.lineItems.find(
      (i) => i.sku && i.sku === row.sku,
    ) ?? order?.lineItems.find((i) => i.stock);

    const clwcaAvailable = matchingItem?.stock?.available ?? null;

    // Build a compact variant stock breakdown string
    const variantStocks = matchingItem?.stock?.variantStocks ?? [];
    const stockBreakdown =
      variantStocks.length > 0
        ? variantStocks
            .slice(0, 30)
            .map((v) => `${v.title ?? v.sku ?? "??"}: ${v.available}`)
            .join(" | ")
            .slice(0, 1900)
        : "";

    const properties: Record<string, unknown> = {
      Product: { title: richText(row.productName) },
      SKU: { rich_text: richText(row.sku) },
      "Total Tickets": { number: row.totalTickets },
      Resolved: { number: row.resolved },
      "Warehouse Knocked": { number: row.warehouseKnocked },
      "Packaging Issues": { number: row.packagingIssues },
      "Delivery Issues": { number: row.deliveryIssues },
      "Damaged / Wrong / Missing": { number: row.damagedWrongMissing },
      "Affected Revenue": { number: row.affectedRevenue },
      "Last Ticket Date": { date: { start: row.lastTicketDate } },
      ...(clwcaAvailable !== null
        ? { "CLWCA-Ecom Available": { number: clwcaAvailable } }
        : {}),
      ...(stockBreakdown
        ? { "Stock Breakdown": { rich_text: richText(stockBreakdown) } }
        : {}),
    };

    if (row.notionPageId) {
      return this.updatePage(row.notionPageId, properties, { iconEmoji: "🏷️" });
    }

    return this.createPage(
      { database_id: env.NOTION_PRODUCT_ANALYTICS_DB_ID },
      properties,
      undefined,
      { iconEmoji: "🏷️" },
    );
  }

  async logAnalysisHistory(input: {
    ticketId: string;
    orderNumber: string | null;
    customerEmail: string | null;
    decision: "resolve" | "knock_warehouse" | "needs_review";
    confidence: number;
    imagesAnalyzed: number;
    issue: TicketIssueDetails | null;
    summary: string;
    suggestedReply: string;
    order?: ShopifyOrderSummary | null;
  }): Promise<{ id: string; url: string }> {
    const now = new Date();
    const nowIso = now.toISOString();
    const labelTime = now.toISOString().replace("T", " ").slice(0, 16) + " UTC";

    const stockSummary = formatStockSummary(input.order ?? null);
    const deliveryInfo = formatDeliveryInfo(input.order ?? null);
    const deliveryStatus = normalizeDeliveryStatus(input.order ?? null);
    const confidencePct = Number((input.confidence * 100).toFixed(0));
    const verdictEmoji =
      input.decision === "resolve"
        ? "✅"
        : input.decision === "knock_warehouse"
          ? "🏭"
          : "🔍";
    const verdictColor =
      input.decision === "resolve"
        ? "green_background"
        : input.decision === "knock_warehouse"
          ? "orange_background"
          : "yellow_background";

    const auditChildren: unknown[] = [
      {
        type: "callout",
        callout: {
          icon: { type: "emoji", emoji: verdictEmoji },
          color: verdictColor,
          rich_text: richText(
            `AI Verdict: ${input.decision.toUpperCase()} (${confidencePct}% confidence) · Ticket #${input.ticketId} · Order ${input.orderNumber ?? "Unknown"} · Vision Images: ${input.imagesAnalyzed}`,
          ),
        },
      },
      {
        type: "heading_3",
        heading_3: { rich_text: richText("AI Triage Summary") },
      },
      {
        type: "paragraph",
        paragraph: { rich_text: richText(input.summary) },
      },
      ...(input.suggestedReply
        ? [
            { type: "divider", divider: {} },
            {
              type: "heading_3",
              heading_3: { rich_text: richText("Suggested Customer Reply") },
            },
            {
              type: "quote",
              quote: { rich_text: richText(input.suggestedReply) },
            },
          ]
        : []),
      ...(stockSummary || deliveryInfo
        ? [
            { type: "divider", divider: {} },
            {
              type: "callout",
              callout: {
                icon: { type: "emoji", emoji: "📦" },
                color: "gray_background",
                rich_text: richText(
                  [
                    deliveryInfo ? `Delivery (${deliveryStatus}): ${deliveryInfo}` : "",
                    stockSummary ? `CLWCA-Ecom Stock: ${stockSummary}` : "",
                  ]
                    .filter(Boolean)
                    .join("\n"),
                ),
              },
            },
          ]
        : []),
    ];

    return this.createPage(
      { database_id: env.NOTION_ANALYSIS_HISTORY_DB_ID },
      {
        Analysis: {
          title: richText(`Ticket #${input.ticketId} — ${labelTime}`),
        },
        "Analyzed At": { date: { start: nowIso } },
        "Ticket Number": { rich_text: richText(input.ticketId) },
        "Order Number": {
          rich_text: richText(input.orderNumber ?? "Unknown"),
        },
        ...(input.customerEmail
          ? { "Customer Email": { email: input.customerEmail } }
          : {}),
        Decision: { select: { name: input.decision } },
        Confidence: { number: confidencePct },
        "Images Analyzed": { number: input.imagesAnalyzed },
        ...(input.issue
          ? {
              "Issue Category": { select: { name: input.issue.category } },
              Priority: { select: { name: input.issue.priority } },
            }
          : {}),
        Summary: { rich_text: richText(input.summary) },
        "Suggested Reply": { rich_text: richText(input.suggestedReply) },
        ...(stockSummary
          ? { "Stock Info": { rich_text: richText(stockSummary) } }
          : {}),
        "Delivery Status": { select: { name: deliveryStatus } },
        ...(deliveryInfo
          ? { "Delivery Info": { rich_text: richText(deliveryInfo) } }
          : {}),
      },
      auditChildren,
      { iconEmoji: verdictEmoji },
    );
  }

  async createTodo(
    todo: EmailTodoItem,
    source: "Email" | "Zendesk" | "Manual" = "Email",
  ): Promise<{ id: string; url: string }> {
    const iconEmoji =
      todo.priority === "High"
        ? "🔴"
        : todo.priority === "Medium"
          ? "🟡"
          : "🔵";

    const todoChildren: unknown[] = [
      {
        type: "callout",
        callout: {
          icon: { type: "emoji", emoji: iconEmoji },
          color: todo.priority === "High" ? "red_background" : "gray_background",
          rich_text: richText(
            `Source: ${source} · Priority: ${todo.priority}${todo.reference ? ` · Ref: ${todo.reference}` : ""}`,
          ),
        },
      },
      ...(todo.notes
        ? [
            {
              type: "paragraph",
              paragraph: { rich_text: richText(todo.notes) },
            },
          ]
        : []),
    ];

    return this.createPage(
      { database_id: env.NOTION_TODOS_DB_ID },
      {
        Task: { title: richText(todo.task) },
        Source: { select: { name: source } },
        Priority: { select: { name: todo.priority } },
        Status: { status: { name: "To Do" } },
        ...(todo.dueDate ? { "Due Date": { date: { start: todo.dueDate } } } : {}),
        Reference: { rich_text: richText(todo.reference) },
        Notes: { rich_text: richText(todo.notes) },
      },
      todoChildren,
      { iconEmoji },
    );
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
      return this.updatePage(existingPageId, properties, { iconEmoji: "📅" });
    }

    return this.createPage(
      { database_id: env.NOTION_DAILY_RECORDS_DB_ID },
      properties,
      [
        {
          type: "callout",
          callout: {
            icon: { type: "emoji", emoji: "📅" },
            color: "blue_background",
            rich_text: richText(summary),
          },
        },
      ],
      { iconEmoji: "📅" },
    );
  }

  async createDailyProductReportSubpage(input: {
    metrics: DailyMetrics;
    summary: string;
    products: ProductAnalyticsRow[];
    categories: Array<{ category: string; count: number }>;
  }): Promise<{ id: string; url: string }> {
    const { metrics, summary, products, categories } = input;
    const totalRev = products
      .reduce((acc, p) => acc + p.affectedRevenue, 0)
      .toFixed(2);

    const topProducts = products.slice(0, 12);
    const barLabels = topProducts.map((p) =>
      `"${p.productName.replace(/"/g, "'").slice(0, 22)}"`,
    );
    const barValues = topProducts.map((p) => p.totalTickets);

    const productChartMermaid =
      topProducts.length > 0
        ? [
            "xychart-beta",
            `    title "Support Tickets by Product (${metrics.date})"`,
            `    x-axis [${barLabels.join(", ")}]`,
            `    y-axis "Tickets" 0 --> ${Math.max(...barValues, 2) + 1}`,
            `    bar [${barValues.join(", ")}]`,
          ].join("\n")
        : "flowchart LR\n    A[No product tickets yet]";

    const categoryPieMermaid =
      categories.length > 0
        ? [
            "pie showData",
            `    title "Issue Categories (${metrics.date})"`,
            ...categories.map(
              (c) => `    "${c.category.replace(/"/g, "'")}" : ${c.count}`,
            ),
          ].join("\n")
        : 'pie showData\n    title "Issue Categories"\n    "None" : 1';

    const tableRows = [
      [
        "Product",
        "SKU",
        "Tickets",
        "Resolved",
        "Warehouse",
        "Packaging",
        "Delivery",
        "Dmg/Wrong/Miss",
        "Revenue ($)",
      ],
      ...(products.length > 0
        ? products.slice(0, 40).map((p) => [
            p.productName,
            p.sku || "-",
            String(p.totalTickets),
            String(p.resolved),
            String(p.warehouseKnocked),
            String(p.packagingIssues),
            String(p.deliveryIssues),
            String(p.damagedWrongMissing),
            `$${p.affectedRevenue.toFixed(2)}`,
          ])
        : [["No products logged yet", "-", "0", "0", "0", "0", "0", "0", "$0.00"]]),
    ].map((cols) => ({
      type: "table_row",
      table_row: {
        cells: cols.map((cell) => richText(cell)),
      },
    }));

    const kpiCard = (
      emoji: string,
      color: string,
      label: string,
      value: string,
    ) => ({
      type: "column",
      column: {
        children: [
          {
            type: "callout",
            callout: {
              icon: { type: "emoji", emoji },
              color,
              rich_text: richText(`${label}\n${value}`),
            },
          },
        ],
      },
    });

    const children: unknown[] = [
      {
        type: "callout",
        callout: {
          icon: { type: "emoji", emoji: "📑" },
          color: "blue_background",
          rich_text: richText(
            `Daily Support & Product Quality Briefing (${metrics.date}) · Emails Scanned: ${metrics.emailsScanned} · Action Items Created: ${metrics.todosCreated}`,
          ),
        },
      },
      {
        type: "column_list",
        column_list: {
          children: [
            kpiCard("🎫", "gray_background", "Tickets Analyzed", `${metrics.ticketsAnalyzed} total`),
            kpiCard("✅", "green_background", "Auto-Resolved", `${metrics.autoDraftedResolved} drafts`),
            kpiCard("🏭", "orange_background", "Warehouse Knocked", `${metrics.warehouseKnocked} escalations`),
            kpiCard("💰", "purple_background", "Affected Revenue", `$${totalRev}`),
          ],
        },
      },
      { type: "divider", divider: {} },
      {
        type: "heading_2",
        heading_2: { rich_text: richText("Executive Summary") },
      },
      {
        type: "quote",
        quote: {
          color: "blue_background",
          rich_text: richText(summary),
        },
      },
      { type: "divider", divider: {} },
      {
        type: "heading_2",
        heading_2: { rich_text: richText("Visual Telemetry") },
      },
      {
        type: "column_list",
        column_list: {
          children: [
            {
              type: "column",
              column: {
                children: [
                  {
                    type: "heading_3",
                    heading_3: { rich_text: richText("Support Tickets by Product") },
                  },
                  {
                    type: "code",
                    code: {
                      language: "mermaid",
                      rich_text: richText(productChartMermaid),
                    },
                  },
                ],
              },
            },
            {
              type: "column",
              column: {
                children: [
                  {
                    type: "heading_3",
                    heading_3: { rich_text: richText("Issue Category Distribution") },
                  },
                  {
                    type: "code",
                    code: {
                      language: "mermaid",
                      rich_text: richText(categoryPieMermaid),
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      { type: "divider", divider: {} },
      {
        type: "heading_2",
        heading_2: { rich_text: richText("Product-by-Product Breakdown") },
      },
      {
        type: "table",
        table: {
          table_width: 9,
          has_column_header: true,
          has_row_header: false,
          children: tableRows,
        },
      },
    ];

    return this.createPage(
      { page_id: env.NOTION_REPORT_PAGE_ID },
      {
        title: { title: richText(`Support & Product Report — ${metrics.date}`) },
      },
      children,
      { iconEmoji: "📑", coverUrl: REPORT_COVER_URL },
    );
  }
}
