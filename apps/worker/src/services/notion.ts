import type {
  DailyMetrics,
  EmailTodoItem,
  ShopifyOrderSummary,
  TicketIssueDetails,
} from "@express-supports/shared";
import type { WorkerRuntimeConfig } from "../config.js";
import type { ProductAnalyticsRow } from "../db/neonStore.js";

function richText(content: string) {
  return [{ text: { content: content.slice(0, 1900) } }];
}

function sanitizeSelectOption(value: string): string {
  return (
    value.replace(/,/g, " ").replace(/\s+/g, " ").trim().slice(0, 95) ||
    "General / Unknown"
  );
}

function formatStockSummary(order: ShopifyOrderSummary | null): string {
  if (!order) return "";
  return order.lineItems
    .filter((i) => i.stock)
    .map((i) => {
      const s = i.stock!;
      const name = i.variantTitle ? `${i.title} (${i.variantTitle})` : i.title;
      return `${name}: ${s.locationName} ${s.available ?? 0} avail, ${s.onHand ?? 0} on hand; Online Store: ${s.onlineStorePublished ? "Yes" : "No"}`;
    })
    .join(" | ")
    .slice(0, 1900);
}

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

function normalizeDeliveryStatus(order: ShopifyOrderSummary | null): string {
  if (!order) return "UNKNOWN";
  const raw = (
    order.delivery?.fulfillments?.[0]?.displayStatus ??
    order.fulfillmentStatus ??
    ""
  ).toUpperCase();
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
  if (raw.includes("UNFULFILLED") || raw === "" || raw === "PENDING")
    return "UNFULFILLED";
  return "UNKNOWN";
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

export class WorkerNotionService {
  constructor(private readonly cfg: WorkerRuntimeConfig) {}

  isConfigured(): boolean {
    return Boolean(this.cfg.notionToken);
  }

  private async notionFetch(
    method: "POST" | "PATCH",
    path: string,
    body: unknown,
  ): Promise<{ id: string; url: string }> {
    if (!this.cfg.notionToken) {
      throw new Error("NOTION_TOKEN secret is not configured on the Worker.");
    }
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.notionToken}`,
        "Content-Type": "application/json",
        "Notion-Version": "2022-06-28",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`Notion API ${method} ${path} failed (${res.status}): ${await res.text()}`);
    }

    const json = (await res.json()) as { id: string; url?: string };
    return {
      id: json.id,
      url: json.url ?? `https://www.notion.so/${json.id.replace(/-/g, "")}`,
    };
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
    const stockSummary = formatStockSummary(input.order ?? null);
    const deliveryInfo = formatDeliveryInfo(input.order ?? null);
    const deliveryStatus = normalizeDeliveryStatus(input.order ?? null);
    const iconEmoji = followupIcon(input.followup, input.status);
    const icon = { type: "emoji", emoji: iconEmoji };

    const properties: Record<string, unknown> = {
      Name: { title: richText(input.name) },
      Followup: { select: { name: input.followup } },
      "Ticket Number": { rich_text: richText(input.ticketId) },
      "Order Number": { rich_text: richText(input.orderNumber ?? "Unknown") },
      ...(input.customerEmail ? { "Customer Email": { email: input.customerEmail } } : {}),
      "Issue Category": { select: { name: input.issue.category } },
      Reason: { rich_text: richText(input.issue.reason) },
      Priority: { select: { name: input.issue.priority } },
      Status: { status: { name: input.status } },
      Product: { select: { name: sanitizeSelectOption(input.productName || "General / Unknown") } },
      SKU: { rich_text: richText(input.sku ?? "") },
      ...(input.orderValue !== null ? { "Order Value": { number: input.orderValue } } : {}),
      "Reported At": { date: { start: new Date().toISOString() } },
      ...(stockSummary ? { "CLWCA-Ecom Stock": { rich_text: richText(stockSummary) } } : {}),
      "Delivery Status": { select: { name: deliveryStatus } },
      ...(deliveryInfo ? { "Delivery Info": { rich_text: richText(deliveryInfo) } } : {}),
    };

    if (input.existingPageId) {
      return this.notionFetch("PATCH", `/pages/${input.existingPageId}`, {
        properties,
        icon,
      });
    }

    const children: unknown[] = [
      {
        type: "callout",
        callout: {
          icon,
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

    return this.notionFetch("POST", "/pages", {
      parent: { database_id: this.cfg.notionIssuesDbId },
      icon,
      properties,
      children,
    });
  }

  async upsertProductAnalytics(
    row: ProductAnalyticsRow,
    order?: ShopifyOrderSummary | null,
  ): Promise<{ id: string; url: string }> {
    const matchingItem =
      order?.lineItems.find((i) => i.sku && i.sku === row.sku) ??
      order?.lineItems.find((i) => i.stock);
    const clwcaAvailable = matchingItem?.stock?.available ?? null;
    const variantStocks = matchingItem?.stock?.variantStocks ?? [];
    const stockBreakdown =
      variantStocks.length > 0
        ? variantStocks
            .slice(0, 30)
            .map((v) => `${v.title ?? v.sku ?? "??"}: ${v.available}`)
            .join(" | ")
            .slice(0, 1900)
        : "";

    const icon = { type: "emoji", emoji: "🏷️" };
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
      ...(clwcaAvailable !== null ? { "CLWCA-Ecom Available": { number: clwcaAvailable } } : {}),
      ...(stockBreakdown ? { "Stock Breakdown": { rich_text: richText(stockBreakdown) } } : {}),
    };

    if (row.notionPageId) {
      return this.notionFetch("PATCH", `/pages/${row.notionPageId}`, {
        properties,
        icon,
      });
    }
    return this.notionFetch("POST", "/pages", {
      parent: { database_id: this.cfg.notionProductAnalyticsDbId },
      icon,
      properties,
    });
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
    const nowIso = new Date().toISOString();
    const labelTime = nowIso.replace("T", " ").slice(0, 16) + " UTC";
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

    const children: unknown[] = [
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

    return this.notionFetch("POST", "/pages", {
      parent: { database_id: this.cfg.notionAnalysisHistoryDbId },
      icon: { type: "emoji", emoji: verdictEmoji },
      properties: {
        Analysis: { title: richText(`Ticket #${input.ticketId} — ${labelTime}`) },
        "Analyzed At": { date: { start: nowIso } },
        "Ticket Number": { rich_text: richText(input.ticketId) },
        "Order Number": { rich_text: richText(input.orderNumber ?? "Unknown") },
        ...(input.customerEmail ? { "Customer Email": { email: input.customerEmail } } : {}),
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
        ...(stockSummary ? { "Stock Info": { rich_text: richText(stockSummary) } } : {}),
        "Delivery Status": { select: { name: deliveryStatus } },
        ...(deliveryInfo ? { "Delivery Info": { rich_text: richText(deliveryInfo) } } : {}),
      },
      children,
    });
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

    const children: unknown[] = [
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
        ? [{ type: "paragraph", paragraph: { rich_text: richText(todo.notes) } }]
        : []),
    ];

    return this.notionFetch("POST", "/pages", {
      parent: { database_id: this.cfg.notionTodosDbId },
      icon: { type: "emoji", emoji: iconEmoji },
      properties: {
        Task: { title: richText(todo.task) },
        Source: { select: { name: source } },
        Priority: { select: { name: todo.priority } },
        Status: { status: { name: "To Do" } },
        ...(todo.dueDate ? { "Due Date": { date: { start: todo.dueDate } } } : {}),
        Reference: { rich_text: richText(todo.reference) },
        Notes: { rich_text: richText(todo.notes) },
      },
      children,
    });
  }

  async upsertDailyRecord(
    metrics: DailyMetrics,
    summary: string,
    existingPageId: string | null,
  ): Promise<{ id: string; url: string }> {
    const icon = { type: "emoji", emoji: "📅" };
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
      return this.notionFetch("PATCH", `/pages/${existingPageId}`, {
        properties,
        icon,
      });
    }
    return this.notionFetch("POST", "/pages", {
      parent: { database_id: this.cfg.notionDailyRecordsDbId },
      icon,
      properties,
      children: [
        {
          type: "callout",
          callout: {
            icon,
            color: "blue_background",
            rich_text: richText(summary),
          },
        },
      ],
    });
  }

  async createDailyProductReportSubpage(input: {
    metrics: DailyMetrics;
    summary: string;
    products: ProductAnalyticsRow[];
    categories: Array<{ category: string; count: number }>;
  }): Promise<{ id: string; url: string }> {
    const { metrics, summary, products, categories } = input;
    const totalRev = products.reduce((acc, p) => acc + p.affectedRevenue, 0).toFixed(2);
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

    const children = [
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
      { type: "heading_2", heading_2: { rich_text: richText("Executive Summary") } },
      {
        type: "quote",
        quote: {
          color: "blue_background",
          rich_text: richText(summary),
        },
      },
      { type: "divider", divider: {} },
      { type: "heading_2", heading_2: { rich_text: richText("Visual Telemetry") } },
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

    return this.notionFetch("POST", "/pages", {
      parent: { page_id: this.cfg.notionReportPageId },
      icon: { type: "emoji", emoji: "📑" },
      cover: { type: "external", external: { url: REPORT_COVER_URL } },
      properties: {
        title: { title: richText(`Support & Product Report — ${metrics.date}`) },
      },
      children,
    });
  }
}
