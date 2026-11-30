import type {
  AnalyzeProgressEvent,
  DailyMetrics,
  ExecuteTicketAction,
  ExecuteTicketActionResponse,
  TicketAnalysisResult,
  ZendeskTicketPayload,
} from "@express-supports/shared";
import { env } from "../config/env.js";
import { SupportStore } from "../db/sqlite.js";
import { NvidiaAiService } from "./ai.js";
import { createEmailProvider, type EmailProvider } from "./email/index.js";
import { NotionService } from "./notion.js";
import { ShopifyService } from "./shopify.js";

export class SupportWorkflowService {
  readonly store: SupportStore;
  readonly ai: NvidiaAiService;
  readonly shopify: ShopifyService;
  readonly notion: NotionService;
  readonly email: EmailProvider;

  constructor() {
    this.store = new SupportStore();
    this.ai = new NvidiaAiService();
    this.shopify = new ShopifyService();
    this.notion = new NotionService();
    this.email = createEmailProvider();
  }

  async analyzeTicket(
    payload: ZendeskTicketPayload,
    onProgress?: (event: AnalyzeProgressEvent) => void,
  ): Promise<TicketAnalysisResult> {
    const emit = (event: Omit<AnalyzeProgressEvent, "type">) => {
      onProgress?.({ type: "progress", ...event });
    };

    const tHints = Date.now();
    emit({
      step: "extract_hints",
      status: "running",
      detail: "Scanning ticket for order # and customer email...",
    });
    const hints = await this.ai.extractLookupHints(payload);
    emit({
      step: "extract_hints",
      status: "done",
      detail: `Order: ${hints.orderNumber ?? "none"} • Email: ${hints.customerEmail ?? "none"}`,
      elapsedMs: Date.now() - tHints,
    });

    const tShopify = Date.now();
    emit({
      step: "query_shopify",
      status: "running",
      detail: this.shopify.isConfigured()
        ? `Querying Shopify (${env.SHOPIFY_SHOP_DOMAIN})...`
        : "Shopify not configured, skipping order lookup",
    });
    const order = await this.shopify.findOrder(
      hints.orderNumber,
      hints.customerEmail,
    );
    emit({
      step: "query_shopify",
      status: "done",
      detail: order
        ? `Matched ${order.name} (${order.fulfillmentStatus || "UNFULFILLED"})`
        : "No matching Shopify order found",
      elapsedMs: Date.now() - tShopify,
    });

    const tAi = Date.now();
    emit({
      step: "ai_triage",
      status: "running",
      detail: `Running AI triage (${env.NVIDIA_MODEL})...`,
    });
    const triage = await this.ai.triageTicket(payload, order);
    emit({
      step: "ai_triage",
      status: "done",
      detail: `Verdict: ${triage.decision} (${Math.round(triage.confidence * 100)}% confidence)`,
      elapsedMs: Date.now() - tAi,
    });

    const resolvedOrderNumber = order?.name ?? hints.orderNumber;
    const resolvedEmail = order?.email ?? hints.customerEmail;

    this.store.recordTicketAnalysis({
      ticketId: payload.ticketId,
      orderNumber: resolvedOrderNumber,
      customerEmail: resolvedEmail,
      decision: triage.decision,
      summary: triage.summary,
    });

    emit({
      step: "complete",
      status: "done",
      detail: "Analysis ready",
    });

    return {
      ticketId: payload.ticketId,
      decision: triage.decision,
      confidence: triage.confidence,
      extractedOrderNumber: resolvedOrderNumber,
      extractedCustomerEmail: resolvedEmail,
      order,
      summary: triage.summary,
      suggestedReply: triage.suggestedReply,
      issue: triage.issue,
    };
  }

  async executeTicketAction(
    payload: ExecuteTicketAction,
  ): Promise<ExecuteTicketActionResponse> {
    let notionIssueUrl: string | null = null;
    let warehouseEmailSent = false;

    if (payload.action === "mark_resolved") {
      this.store.recordTicketExecution({
        ticketId: payload.ticketId,
        orderNumber: payload.orderNumber ?? null,
        customerEmail: payload.customerEmail ?? null,
        resolved: true,
      });
      return {
        ok: true,
        notionIssueUrl: null,
        warehouseEmailSent: false,
        message: `Ticket #${payload.ticketId} marked resolved in daily log.`,
      };
    }

    const issue = payload.issue ?? {
      category: "Other" as const,
      reason: payload.warehouseNotes || payload.subject || "Customer reported an order issue",
      priority: "Medium" as const,
    };

    const status =
      payload.action === "knock_warehouse" ? "Warehouse Knocked" : "New";

    if (this.notion.isConfigured()) {
      const created = await this.notion.createOrderIssue({
        ticketId: payload.ticketId,
        orderNumber: payload.orderNumber ?? null,
        customerEmail: payload.customerEmail ?? null,
        issue,
        status,
      });
      notionIssueUrl = created.url;
    }

    if (
      payload.action === "knock_warehouse" &&
      env.WAREHOUSE_EMAIL.length > 0 &&
      this.email.isConfigured()
    ) {
      const orderRef = payload.orderNumber ?? "Unknown Order";
      await this.email.sendEmail({
        to: env.WAREHOUSE_EMAIL,
        cc: env.WAREHOUSE_CC_EMAILS,
        subject: `[${issue.priority} Priority] Warehouse Check — ${orderRef} / Zendesk #${payload.ticketId}`,
        text: [
          `Hello Warehouse Team,`,
          ``,
          `Please check the following customer issue:`,
          `- Zendesk Ticket: #${payload.ticketId}`,
          `- Shopify Order: ${orderRef}`,
          `- Customer Email: ${payload.customerEmail ?? "N/A"}`,
          `- Category: ${issue.category}`,
          `- Priority: ${issue.priority}`,
          `- Reason: ${issue.reason}`,
          payload.warehouseNotes ? `- Agent Notes: ${payload.warehouseNotes}` : "",
          notionIssueUrl ? `- Notion Issue: ${notionIssueUrl}` : "",
          ``,
          `Please reply with an update so we can inform the customer.`,
        ]
          .filter(Boolean)
          .join("\n"),
      });
      warehouseEmailSent = true;
    }

    this.store.recordTicketExecution({
      ticketId: payload.ticketId,
      orderNumber: payload.orderNumber ?? null,
      customerEmail: payload.customerEmail ?? null,
      warehouseKnocked: payload.action === "knock_warehouse",
      issueLogged: Boolean(notionIssueUrl),
      notionIssueUrl,
    });

    const parts: string[] = [];
    if (notionIssueUrl) parts.push("Logged issue in Notion");
    if (warehouseEmailSent) {
      parts.push(`Emailed warehouse via ${this.email.name}`);
    } else if (payload.action === "knock_warehouse") {
      parts.push("Warehouse email skipped (check WAREHOUSE_EMAIL / email credentials)");
    }

    return {
      ok: true,
      notionIssueUrl,
      warehouseEmailSent,
      message: parts.join(" • ") || "Action recorded locally",
    };
  }

  async syncEmailsToTodos(): Promise<{
    provider: string;
    scanned: number;
    todosCreated: number;
    todoUrls: string[];
  }> {
    if (!this.email.isConfigured()) {
      throw new Error(
        `Email provider "${this.email.name}" is not configured yet in .env.`,
      );
    }

    const unread = await this.email.listUnreadMessages(10);
    let scanned = 0;
    let todosCreated = 0;
    const todoUrls: string[] = [];

    for (const msg of unread) {
      if (this.store.hasProcessedEmail(msg.id)) {
        continue;
      }
      scanned += 1;

      const todos = await this.ai.extractTodosFromEmail({
        sender: msg.sender,
        subject: msg.subject,
        body: msg.body,
        receivedAt: msg.receivedAt,
      });

      let createdForMsg = 0;
      for (const todo of todos) {
        if (this.notion.isConfigured()) {
          const page = await this.notion.createTodo(todo, "Email");
          todoUrls.push(page.url);
        }
        createdForMsg += 1;
        todosCreated += 1;
      }

      this.store.markEmailProcessed({
        messageId: msg.id,
        provider: this.email.name,
        sender: msg.sender,
        subject: msg.subject,
        todosCreated: createdForMsg,
      });
    }

    return {
      provider: this.email.name,
      scanned,
      todosCreated,
      todoUrls,
    };
  }

  getTodayMetrics(): DailyMetrics {
    return this.store.getDailyMetrics();
  }

  async syncDailyRecord(dateStr?: string): Promise<{
    metrics: DailyMetrics;
    summary: string;
    notionRecordUrl: string | null;
  }> {
    const metrics = this.store.getDailyMetrics(dateStr);
    const summaries = this.store.getDailyTicketSummaries(metrics.date);
    const summary = await this.ai.summarizeDay(metrics, summaries);

    let notionRecordUrl: string | null = null;
    if (this.notion.isConfigured()) {
      const existingId = this.store.getDailyNotionPageId(metrics.date);
      const saved = await this.notion.upsertDailyRecord(
        metrics,
        summary,
        existingId,
      );
      this.store.saveDailyNotionPageId(metrics.date, saved.id);
      notionRecordUrl = saved.url;
    }

    return { metrics, summary, notionRecordUrl };
  }
}
