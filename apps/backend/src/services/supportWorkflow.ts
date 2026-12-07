import {
  dataUrlsToEmailAttachments,
  isShopifyError,
  sanitizeErrorText,
  type AnalyzeProgressEvent,
  type CreateEmailDraftInput,
  type DailyMetrics,
  type DraftEmail,
  type ExecuteTicketAction,
  type ExecuteTicketActionResponse,
  type ShopifyErrorInfo,
  type ShopifyOrderSummary,
  type TicketAnalysisResult,
  type ZendeskTicketPayload,
} from "@express-supports/shared";
import { env } from "../config/env.js";
import { resolveWarehouseRouting } from "../config/warehouseContacts.js";
import { PostgresSupportStore } from "../db/postgres.js";
import { NvidiaAiService } from "./ai.js";
import { createEmailProvider, type EmailProvider } from "./email/index.js";
import {
  extractDeliveryDateString,
  extractOrderDateString,
  extractTrackingString,
  GoogleSheetsService,
  mapIssueToSheetDropdown,
  mapPriorityToSheetDropdown,
  mapResultToSheetDropdown,
  mapTriageToSheetFollowup,
  mapTriageToSheetStatus,
} from "./googleSheets.js";
import { NeonAuthService } from "./neonAuth.js";
import { NeonFunctionsService } from "./neonFunctions.js";
import { NeonRealtimeService } from "./neonRealtime.js";
import { NeonStorageService } from "./neonStorage.js";
import {
  NotionService,
  type FollowupOption,
  type TrackerStatusOption,
} from "./notion.js";
import { ShopifyService } from "./shopify.js";

export class SupportWorkflowService {
  readonly store: PostgresSupportStore;
  readonly ai: NvidiaAiService;
  shopify: ShopifyService;
  readonly notion: NotionService;
  readonly sheets: GoogleSheetsService;
  readonly email: EmailProvider;
  readonly neonAuth: NeonAuthService;
  readonly neonStorage: NeonStorageService;
  readonly neonFunctions: NeonFunctionsService;
  readonly neonRealtime: NeonRealtimeService;

  constructor() {
    this.store = new PostgresSupportStore();
    this.ai = new NvidiaAiService();
    this.shopify = new ShopifyService(null);
    this.notion = new NotionService();
    this.sheets = new GoogleSheetsService(this.store);
    this.email = createEmailProvider();
    this.neonAuth = new NeonAuthService();
    this.neonStorage = new NeonStorageService();
    this.neonFunctions = new NeonFunctionsService();
    this.neonRealtime = new NeonRealtimeService();
  }

  async init(): Promise<void> {
    await this.store.migrate();
    const persistedShopifyToken = await this.store.getKvState(
      "shopify_admin_token",
    );
    if (persistedShopifyToken) {
      this.shopify = new ShopifyService(persistedShopifyToken);
    }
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
    let order: ShopifyOrderSummary | null = null;
    let shopifyError: ShopifyErrorInfo | null = null;
    try {
      order = await this.shopify.findOrder(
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
    } catch (err) {
      shopifyError = isShopifyError(err)
        ? err.toInfo()
        : {
            code: "SHOPIFY_API_ERROR",
            message: sanitizeErrorText(
              err instanceof Error ? err.message : String(err),
              "Shopify order lookup failed.",
            ),
            reauthRequired: false,
            status: null,
            requestId: null,
          };
      emit({
        step: "query_shopify",
        status: "warning",
        detail: shopifyError.reauthRequired
          ? "Shopify session expired — continuing without order data"
          : "Shopify lookup failed — continuing without order data",
        elapsedMs: Date.now() - tShopify,
      });
    }

    const internalHistory = await this.store
      .getCustomerHistory({
        customerEmail: order?.email ?? hints.customerEmail,
        orderNumber: order?.name ?? hints.orderNumber,
        currentTicketId: payload.ticketId,
      })
      .catch(() => []);

    const tAi = Date.now();
    const imageCount = payload.images?.length ?? 0;
    const priorCount = (payload.previousTickets?.length ?? 0) + internalHistory.filter((h) => h.ticketId !== payload.ticketId).length;
    const activeModel =
      imageCount > 0 ? env.NVIDIA_VISION_MODEL : env.NVIDIA_MODEL;
    emit({
      step: "ai_triage",
      status: "running",
      detail:
        imageCount > 0
          ? `Running Vision AI (${activeModel}) on text + ${imageCount} image(s)${priorCount > 0 ? ` + ${priorCount} prior history item(s)` : ""}...`
          : `Running AI triage (${activeModel})${priorCount > 0 ? ` with ${priorCount} prior history item(s)` : ""}...`,
    });
    const triage = await this.ai.triageTicket(
      payload,
      order,
      internalHistory,
      shopifyError?.message ?? null,
    );
    emit({
      step: "ai_triage",
      status: "done",
      detail: `Verdict: ${triage.decision} (${Math.round(triage.confidence * 100)}% confidence${imageCount > 0 ? `, ${imageCount} image(s) analyzed` : ""})`,
      elapsedMs: Date.now() - tAi,
    });

    const resolvedOrderNumber = order?.name ?? hints.orderNumber;
    const resolvedEmail = order?.email ?? hints.customerEmail;
    const issueCategory = triage.issue?.category ?? null;

    await this.store.recordTicketAnalysis({
      ticketId: payload.ticketId,
      orderNumber: resolvedOrderNumber,
      customerEmail: resolvedEmail,
      decision: triage.decision,
      summary: triage.summary,
      issueCategory,
    });

    const orderValue = order?.totalPrice ? Number(order.totalPrice) || 0 : 0;
    const affectedProducts = await this.store.recordTicketProducts({
      ticketId: payload.ticketId,
      products: (order?.lineItems ?? []).map((item) => ({
        title: item.title,
        sku: item.sku,
      })),
      orderValue,
      issueCategory,
    });

    const todos = [...(triage.todos ?? [])];
    const routingContextText = [
      payload.subject,
      triage.summary,
      triage.issue?.reason ?? "",
      ...payload.messages.slice(-8).map((m) => m.body),
      ...(payload.previousTickets ?? []).flatMap((pt) => [
        pt.subject,
        ...(pt.messages ?? []).slice(-3).map((m) => m.body),
      ]),
    ].join(" ");

    let resolvedDraftEmail: DraftEmail | null = null;
    if (triage.draftEmail && triage.draftEmail.audience !== "customer") {
      const whRoute = resolveWarehouseRouting({
        text: routingContextText,
        issueCategory: triage.issue?.category ?? null,
        order,
        aiTo: triage.draftEmail.to,
        aiCc: triage.draftEmail.cc,
      });
      resolvedDraftEmail = {
        ...triage.draftEmail,
        to: whRoute.to.join(", "),
        cc: whRoute.cc.join(", ") || null,
      };
    }

    const existing = await this.store.getTicketNotionState(payload.ticketId);
    let notionTrackerUrl: string | null = null;
    let notionAnalysisUrl: string | null = null;
    const notionTodoUrls: string[] = [];
    let emailDraftId: string | null = existing.emailDraftId;
    let emailDraftUrl: string | null = existing.emailDraftUrl;

    if (this.notion.isConfigured()) {
      const tNotion = Date.now();
      emit({
        step: "sync_notion",
        status: "running",
        detail: "Saving tracker, todos, draft email & Product Analytics...",
      });

      const followup: FollowupOption =
        triage.decision === "knock_warehouse"
          ? "Needs Warehouse"
          : triage.decision === "needs_review"
            ? "Follow Up Today"
            : "None";
      const status: TrackerStatusOption =
        triage.decision === "knock_warehouse"
          ? "Warehouse Knocked"
          : triage.decision === "needs_review"
            ? "In Review"
            : "New";

      const displayName =
        order?.customerName ||
        payload.customerName ||
        resolvedEmail ||
        `Ticket #${payload.ticketId}`;
      const primaryProduct = order?.lineItems?.[0]?.title ?? "General / Unknown";
      const allSkus = (order?.lineItems ?? [])
        .map((i) => i.sku)
        .filter(Boolean)
        .join(", ");

      const saved = await this.notion.upsertCustomerFollowup({
        existingPageId: existing.notionPageId,
        name: displayName,
        followup,
        ticketId: payload.ticketId,
        orderNumber: resolvedOrderNumber,
        customerEmail: resolvedEmail,
        issue: triage.issue ?? {
          category: "Other",
          reason: triage.summary,
          priority: "Low",
        },
        status,
        productName: primaryProduct,
        sku: allSkus || null,
        orderValue: order ? orderValue : null,
        order,
      });
      await this.store.saveTicketNotionPage(payload.ticketId, saved.id, saved.url);
      notionTrackerUrl = saved.url;

      for (const prodRow of affectedProducts) {
        const savedProd = await this.notion.upsertProductAnalytics(prodRow, order);
        if (!prodRow.notionPageId) {
          await this.store.saveProductNotionPageId(prodRow.productName, savedProd.id);
        }
      }

      const loggedAnalysis = await this.notion.logAnalysisHistory({
        ticketId: payload.ticketId,
        orderNumber: resolvedOrderNumber,
        customerEmail: resolvedEmail,
        decision: triage.decision,
        confidence: triage.confidence,
        imagesAnalyzed: imageCount,
        issue: triage.issue,
        summary: triage.summary,
        suggestedReply: triage.suggestedReply,
        order,
      });
      notionAnalysisUrl = loggedAnalysis.url;

      let createdTodosCount = 0;
      for (const todo of todos) {
        const existingTodoUrl = await this.store.getTicketTodoUrl(
          payload.ticketId,
          todo.task,
        );
        if (existingTodoUrl) {
          notionTodoUrls.push(existingTodoUrl);
          continue;
        }
        const createdTodo = await this.notion.createTodo(todo, "Zendesk");
        await this.store.saveTicketTodo(
          payload.ticketId,
          todo.task,
          createdTodo.id,
          createdTodo.url,
        );
        notionTodoUrls.push(createdTodo.url);
        createdTodosCount += 1;
      }

      if (
        this.email.isConfigured() &&
        resolvedDraftEmail?.to &&
        !emailDraftId
      ) {
        try {
          const attachments = dataUrlsToEmailAttachments(
            payload.images ?? [],
            `ticket-${payload.ticketId}`,
          );
          const draft = await this.email.createDraft({
            to: resolvedDraftEmail.to,
            cc: resolvedDraftEmail.cc ?? undefined,
            subject: resolvedDraftEmail.subject,
            text: resolvedDraftEmail.body,
            attachments,
          });
          emailDraftId = draft.id;
          emailDraftUrl = draft.webUrl;
          await this.store.saveTicketEmailDraft(
            payload.ticketId,
            draft.id,
            draft.webUrl,
          );
        } catch {
          // Non-fatal: user can still copy or click Save Draft in the sidebar
        }
      }

      const extras = [
        createdTodosCount > 0 ? `${createdTodosCount} todo(s)` : "",
        emailDraftId ? `${this.email.name} draft` : "",
      ].filter(Boolean);

      emit({
        step: "sync_notion",
        status: "done",
        detail: `Saved tracker, ${affectedProducts.length} product(s)${extras.length ? ` & ${extras.join(", ")}` : ""}`,
        elapsedMs: Date.now() - tNotion,
      });
    } else if (
      this.email.isConfigured() &&
      resolvedDraftEmail?.to &&
      !emailDraftId
    ) {
      try {
        const attachments = dataUrlsToEmailAttachments(
          payload.images ?? [],
          `ticket-${payload.ticketId}`,
        );
        const draft = await this.email.createDraft({
          to: resolvedDraftEmail.to,
          cc: resolvedDraftEmail.cc ?? undefined,
          subject: resolvedDraftEmail.subject,
          text: resolvedDraftEmail.body,
          attachments,
        });
        emailDraftId = draft.id;
        emailDraftUrl = draft.webUrl;
        await this.store.saveTicketEmailDraft(
          payload.ticketId,
          draft.id,
          draft.webUrl,
        );
      } catch {
        // Non-fatal
      }
    }

    if (this.sheets.isConfigured()) {
      const sheetContext = `${payload.subject} ${triage.summary} ${triage.issue?.reason ?? ""}`;
      await this.sheets
        .upsertFollowupRow({
          ticketId: payload.ticketId,
          orderNumber: resolvedOrderNumber,
          trackingNumber: extractTrackingString(order),
          issue: mapIssueToSheetDropdown(triage.issue, sheetContext),
          status: mapTriageToSheetStatus(triage.decision, order),
          followup: mapTriageToSheetFollowup(triage.decision, order),
          result: mapResultToSheetDropdown(order, sheetContext),
          priority: mapPriorityToSheetDropdown(triage.issue, triage.decision),
          orderDate: extractOrderDateString(order),
          deliveryDate: extractDeliveryDateString(order),
        })
        .catch(() => undefined);
    }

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
      shopifyError,
      summary: triage.summary,
      suggestedReply: triage.suggestedReply,
      issue: triage.issue,
      todos,
      notionTodoUrls,
      draftEmail: resolvedDraftEmail,
      emailDraftId,
      emailDraftUrl,
      notionTrackerUrl,
      notionAnalysisUrl,
    };
  }

  async executeTicketAction(
    payload: ExecuteTicketAction,
  ): Promise<ExecuteTicketActionResponse> {
    let notionIssueUrl: string | null = null;
    let warehouseEmailSent = false;
    const existing = await this.store.getTicketNotionState(payload.ticketId);

    if (payload.action === "mark_resolved") {
      if (this.notion.isConfigured() && existing.notionPageId) {
        const updated = await this.notion.upsertCustomerFollowup({
          existingPageId: existing.notionPageId,
          name: payload.customerEmail || `Ticket #${payload.ticketId}`,
          followup: "Completed",
          ticketId: payload.ticketId,
          orderNumber: payload.orderNumber ?? null,
          customerEmail: payload.customerEmail ?? null,
          issue: payload.issue ?? {
            category: "Other",
            reason: payload.warehouseNotes || "Resolved by Customer Support",
            priority: "Low",
          },
          status: "Resolved",
          productName: null,
          sku: null,
          orderValue: null,
        });
        notionIssueUrl = updated.url;
      }

      await this.store.recordTicketExecution({
        ticketId: payload.ticketId,
        orderNumber: payload.orderNumber ?? null,
        customerEmail: payload.customerEmail ?? null,
        resolved: true,
        notionIssueUrl,
      });

      if (this.sheets.isConfigured()) {
        const resolvedCtx = `${payload.subject ?? ""} ${payload.warehouseNotes ?? ""} ${payload.issue?.reason ?? ""}`;
        await this.sheets
          .upsertFollowupRow({
            ticketId: payload.ticketId,
            orderNumber: payload.orderNumber ?? null,
            trackingNumber: null,
            issue: mapIssueToSheetDropdown(payload.issue ?? null, resolvedCtx),
            status: "Resolved",
            followup: "Completed",
            result: mapResultToSheetDropdown(null, resolvedCtx),
            priority: payload.issue ? mapPriorityToSheetDropdown(payload.issue) : null,
            orderDate: null,
            deliveryDate: null,
          })
          .catch(() => undefined);
      }

      if (this.notion.isConfigured()) {
        for (const prodRow of await this.store.getAllProductAnalytics()) {
          const savedProd = await this.notion.upsertProductAnalytics(prodRow);
          if (!prodRow.notionPageId) {
            await this.store.saveProductNotionPageId(prodRow.productName, savedProd.id);
          }
        }
      }

      return {
        ok: true,
        notionIssueUrl,
        warehouseEmailSent: false,
        message: notionIssueUrl
          ? `Ticket #${payload.ticketId} marked Resolved in Notion & daily log.`
          : `Ticket #${payload.ticketId} marked resolved in daily log.`,
      };
    }

    const issue = payload.issue ?? {
      category: "Other" as const,
      reason:
        payload.warehouseNotes ||
        payload.subject ||
        "Customer reported an order issue",
      priority: "Medium" as const,
    };

    const isKnock = payload.action === "knock_warehouse";
    const status: TrackerStatusOption = isKnock ? "Warehouse Knocked" : "New";
    const followup: FollowupOption = isKnock ? "Needs Warehouse" : "Follow Up Today";

    if (this.notion.isConfigured()) {
      const saved = await this.notion.upsertCustomerFollowup({
        existingPageId: existing.notionPageId,
        name: payload.customerEmail || `Ticket #${payload.ticketId}`,
        followup,
        ticketId: payload.ticketId,
        orderNumber: payload.orderNumber ?? null,
        customerEmail: payload.customerEmail ?? null,
        issue,
        status,
        productName: null,
        sku: null,
        orderValue: null,
      });
      await this.store.saveTicketNotionPage(payload.ticketId, saved.id, saved.url);
      notionIssueUrl = saved.url;
    }

    if (isKnock && this.email.isConfigured()) {
      const orderRef = payload.orderNumber ?? "Unknown Order";
      const customerRef = payload.customerEmail ? ` (${payload.customerEmail})` : "";
      const whRoute = resolveWarehouseRouting({
        text: `${payload.subject ?? ""} ${issue.reason} ${payload.warehouseNotes ?? ""}`,
        issueCategory: issue.category,
      });
      await this.email.sendEmail({
        to: whRoute.to,
        cc: whRoute.cc,
        subject: `Order ${orderRef} (Ticket #${payload.ticketId}) — ${issue.category}`,
        text: [
          `Hi Team,`,
          ``,
          `Order ${orderRef} (Ticket #${payload.ticketId})${customerRef}: ${issue.reason}`,
          ``,
          `Please confirm the status and provide an update so we can inform the customer.`,
          notionIssueUrl ? `\nTracker: ${notionIssueUrl}` : "",
          ``,
          `Thanks,`,
          env.AGENT_NAME,
        ]
          .filter((line) => line !== undefined)
          .join("\n")
          .replace(/\n{3,}/g, "\n\n"),
        attachments: payload.attachments,
      });
      warehouseEmailSent = true;
    }

    await this.store.recordTicketExecution({
      ticketId: payload.ticketId,
      orderNumber: payload.orderNumber ?? null,
      customerEmail: payload.customerEmail ?? null,
      warehouseKnocked: isKnock,
      issueLogged: Boolean(notionIssueUrl),
      notionIssueUrl,
      issueCategory: issue.category,
    });

    if (this.sheets.isConfigured()) {
      const actionCtx = `${payload.subject ?? ""} ${payload.warehouseNotes ?? ""} ${issue.reason}`;
      await this.sheets
        .upsertFollowupRow({
          ticketId: payload.ticketId,
          orderNumber: payload.orderNumber ?? null,
          trackingNumber: null,
          issue: mapIssueToSheetDropdown(issue, actionCtx),
          status: isKnock ? "Escalated" : "In Progress",
          followup: "1st Follow-up",
          result: mapResultToSheetDropdown(null, actionCtx),
          priority: mapPriorityToSheetDropdown(issue, isKnock ? "knock_warehouse" : "needs_review"),
          orderDate: null,
          deliveryDate: null,
          advanceFollowup: isKnock,
        })
        .catch(() => undefined);
    }

    if (this.notion.isConfigured()) {
      for (const prodRow of await this.store.getAllProductAnalytics()) {
        const savedProd = await this.notion.upsertProductAnalytics(prodRow);
        if (!prodRow.notionPageId) {
          await this.store.saveProductNotionPageId(prodRow.productName, savedProd.id);
        }
      }
    }

    const parts: string[] = [];
    if (notionIssueUrl) parts.push("Updated Notion Followup Tracker");
    if (warehouseEmailSent) {
      parts.push(`Emailed warehouse via ${this.email.name}`);
    } else if (isKnock) {
      parts.push("Warehouse email skipped (finish GMAIL_REFRESH_TOKEN)");
    }

    return {
      ok: true,
      notionIssueUrl,
      warehouseEmailSent,
      message: parts.join(" • ") || "Action recorded locally",
    };
  }

  async createEmailDraft(input: CreateEmailDraftInput): Promise<{
    provider: string;
    id: string;
    webUrl: string | null;
  }> {
    if (!this.email.isConfigured()) {
      throw new Error(
        `Email provider "${this.email.name}" is not configured yet in .env.`,
      );
    }
    const draft = await this.email.createDraft({
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      attachments: input.attachments,
    });
    return {
      provider: this.email.name,
      id: draft.id,
      webUrl: draft.webUrl,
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
      if (await this.store.hasProcessedEmail(msg.id)) {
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

      await this.store.markEmailProcessed({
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

  async getTodayMetrics(): Promise<DailyMetrics> {
    return this.store.getDailyMetrics();
  }

  async syncDailyRecord(dateStr?: string): Promise<{
    metrics: DailyMetrics;
    summary: string;
    notionRecordUrl: string | null;
    notionReportUrl: string | null;
  }> {
    const metrics = await this.store.getDailyMetrics(dateStr);
    const summaries = await this.store.getDailyTicketSummaries(metrics.date);
    const summary = await this.ai.summarizeDay(metrics, summaries);

    let notionRecordUrl: string | null = null;
    let notionReportUrl: string | null = null;

    if (this.notion.isConfigured()) {
      const existingId = await this.store.getDailyNotionPageId(metrics.date);
      const saved = await this.notion.upsertDailyRecord(
        metrics,
        summary,
        existingId,
      );
      await this.store.saveDailyNotionPageId(metrics.date, saved.id);
      notionRecordUrl = saved.url;

      const products = await this.store.getAllProductAnalytics();
      for (const prodRow of products) {
        const savedProd = await this.notion.upsertProductAnalytics(prodRow);
        if (!prodRow.notionPageId) {
          await this.store.saveProductNotionPageId(prodRow.productName, savedProd.id);
        }
      }

      const reportSubpage = await this.notion.createDailyProductReportSubpage({
        metrics,
        summary,
        products,
        categories: await this.store.getIssueCategoryCounts(),
      });
      await this.store.saveDailyReportSubpageId(metrics.date, reportSubpage.id);
      notionReportUrl = reportSubpage.url;
    }

    return { metrics, summary, notionRecordUrl, notionReportUrl };
  }
}
