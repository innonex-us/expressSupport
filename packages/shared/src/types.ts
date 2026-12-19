import { z } from "zod";

const IssueCategoryEnum = z.enum([
  "Packaging",
  "Delivery",
  "Missing Item",
  "Damaged",
  "Wrong Item",
  "Other",
]);

function normalizeIssueCategory(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return val;

  const cleaned = trimmed.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  switch (cleaned) {
    case "packaging":
      return "Packaging";
    case "delivery":
      return "Delivery";
    case "missing item":
      return "Missing Item";
    case "damaged":
      return "Damaged";
    case "wrong item":
      return "Wrong Item";
    case "other":
      return "Other";
  }

  if (/\b(packaging|damaged box|box damaged)\b/.test(cleaned)) return "Packaging";
  if (/\b(missing|incomplete|short ship)\b/.test(cleaned)) return "Missing Item";
  if (/\b(wrong|incorrect|mismatch)\b/.test(cleaned)) return "Wrong Item";
  if (/\b(damag|defect|broken|ripped|torn|stain|faulty)\w*/.test(cleaned)) {
    return "Damaged";
  }
  if (
    /\b(deliver|ship|stuck|delay|transit|tracking|carrier|lost|unfulfilled|dispatch|not received)\w*/.test(
      cleaned,
    )
  ) {
    return "Delivery";
  }
  return "Other";
}

export const IssueCategorySchema = z.preprocess(
  normalizeIssueCategory,
  IssueCategoryEnum,
);
export type IssueCategory = z.infer<typeof IssueCategoryEnum>;

const PriorityEnum = z.enum(["High", "Medium", "Low"]);

function normalizePriority(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const cleaned = val.trim().toLowerCase();
  if (!cleaned) return val;
  if (/\b(high|urgent|critical|severe|immediate|p0|p1)\b/.test(cleaned)) {
    return "High";
  }
  if (/\b(low|minor|trivial|p3|p4)\b/.test(cleaned)) {
    return "Low";
  }
  return "Medium";
}

export const PrioritySchema = z.preprocess(normalizePriority, PriorityEnum);
export type Priority = z.infer<typeof PriorityEnum>;

const TicketDecisionEnum = z.enum([
  "resolve",
  "knock_warehouse",
  "needs_review",
]);

function normalizeTicketDecision(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const cleaned = val.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!cleaned) return val;
  if (cleaned === "resolve" || cleaned === "resolved" || cleaned === "auto_resolve") {
    return "resolve";
  }
  if (cleaned.includes("warehouse") || cleaned.includes("escalat") || cleaned === "knock") {
    return "knock_warehouse";
  }
  if (cleaned.includes("review") || cleaned === "manual" || cleaned === "human") {
    return "needs_review";
  }
  return val;
}

export const TicketDecisionSchema = z.preprocess(
  normalizeTicketDecision,
  TicketDecisionEnum,
);
export type TicketDecision = z.infer<typeof TicketDecisionEnum>;

export const ZendeskMessageSchema = z.object({
  author: z.string(),
  role: z.enum(["customer", "agent", "unknown"]).default("unknown"),
  body: z.string(),
  timestamp: z.string().optional(),
  isInternal: z.boolean().optional(),
});
export type ZendeskMessage = z.infer<typeof ZendeskMessageSchema>;

export const PreviousTicketContextSchema = z.object({
  ticketId: z.string(),
  subject: z.string().default(""),
  status: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  tags: z.array(z.string()).optional().default([]),
  isFollowupSource: z.boolean().optional().default(false),
  messages: z.array(ZendeskMessageSchema).optional().default([]),
});
export type PreviousTicketContext = z.infer<typeof PreviousTicketContextSchema>;

export const SideConversationContextSchema = z.object({
  id: z.string().optional(),
  subject: z.string().default(""),
  state: z.string().optional(),
  participants: z.array(z.string()).optional().default([]),
  messages: z.array(ZendeskMessageSchema).optional().default([]),
});
export type SideConversationContext = z.infer<typeof SideConversationContextSchema>;

export const ZendeskTicketPayloadSchema = z.object({
  ticketId: z.string().min(1),
  subject: z.string().default(""),
  customerEmail: z.string().optional(),
  customerName: z.string().optional(),
  orderNumberHint: z.string().optional(),
  ticketStatus: z.string().optional(),
  ticketTags: z.array(z.string()).optional().default([]),
  messages: z.array(ZendeskMessageSchema).min(1),
  previousTickets: z.array(PreviousTicketContextSchema).max(10).optional().default([]),
  sideConversations: z.array(SideConversationContextSchema).max(6).optional().default([]),
  interactionHistoryNotes: z.array(z.string()).max(20).optional().default([]),
  customInstruction: z.string().max(2000).optional(),
  images: z.array(z.string()).max(6).optional().default([]),
  ticketUrl: z.string().optional(),
});
export type ZendeskTicketPayload = z.infer<typeof ZendeskTicketPayloadSchema>;

export const ShopifyFulfillmentTrackingSchema = z.object({
  company: z.string().nullable(),
  number: z.string().nullable(),
  url: z.string().nullable(),
});

export const ShopifyDeliveryEventSchema = z.object({
  status: z.string().nullable(),
  message: z.string().nullable(),
  happenedAt: z.string().nullable(),
  location: z.string().nullable(),
});

export const ShopifyFulfillmentSummarySchema = z.object({
  status: z.string().nullable(),
  displayStatus: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  inTransitAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  estimatedDeliveryAt: z.string().nullable(),
  tracking: z.array(ShopifyFulfillmentTrackingSchema),
  latestEvent: ShopifyDeliveryEventSchema.nullable().optional(),
});

export const ShopifyShippingAddressSchema = z.object({
  name: z.string().nullable(),
  address1: z.string().nullable(),
  address2: z.string().nullable(),
  city: z.string().nullable(),
  provinceCode: z.string().nullable(),
  zip: z.string().nullable(),
  countryCode: z.string().nullable(),
});

export const ShopifyDeliverySummarySchema = z.object({
  shippingMethod: z.string().nullable(),
  shippingCode: z.string().nullable(),
  address: ShopifyShippingAddressSchema.nullable(),
  fulfillments: z.array(ShopifyFulfillmentSummarySchema),
});

export const ShopifyVariantStockSchema = z.object({
  title: z.string(),
  sku: z.string().nullable(),
  available: z.number(),
});

export const ShopifyLineItemStockSchema = z.object({
  locationName: z.string(),
  available: z.number().nullable(),
  onHand: z.number().nullable().optional(),
  onlineStorePublished: z.boolean().nullable().optional(),
  variantStocks: z.array(ShopifyVariantStockSchema).optional(),
});

export const ShopifyLineItemSchema = z.object({
  title: z.string(),
  quantity: z.number(),
  sku: z.string().nullable(),
  variantTitle: z.string().nullable(),
  stock: ShopifyLineItemStockSchema.nullable().optional(),
});

export const ShopifyOrderSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  email: z.string().nullable(),
  customerName: z.string().nullable(),
  financialStatus: z.string().nullable(),
  fulfillmentStatus: z.string().nullable(),
  totalPrice: z.string().nullable(),
  currencyCode: z.string().nullable(),
  shippingSummary: z.string().nullable(),
  tracking: z.array(ShopifyFulfillmentTrackingSchema),
  lineItems: z.array(ShopifyLineItemSchema),
  delivery: ShopifyDeliverySummarySchema.nullable().optional(),
  stockLocation: z.string().optional(),
  stockNotice: z.string().nullable().optional(),
  adminUrl: z.string().optional(),
});
export type ShopifyOrderSummary = z.infer<typeof ShopifyOrderSummarySchema>;

export const TicketIssueDetailsSchema = z.object({
  category: IssueCategorySchema,
  reason: z.string(),
  priority: PrioritySchema,
});
export type TicketIssueDetails = z.infer<typeof TicketIssueDetailsSchema>;

export const EmailTodoItemSchema = z.object({
  task: z.string(),
  priority: PrioritySchema,
  dueDate: z.string().nullable(),
  reference: z.string(),
  notes: z.string(),
});
export type EmailTodoItem = z.infer<typeof EmailTodoItemSchema>;

const DraftEmailAudienceEnum = z.enum(["warehouse", "customer", "internal"]);

function normalizeEmailAudience(val: unknown): unknown {
  if (typeof val !== "string" || !val.trim()) return "customer";
  const cleaned = val.trim().toLowerCase();
  if (cleaned.includes("warehouse") || cleaned.includes("fulfillment") || cleaned.includes("logistics")) {
    return "warehouse";
  }
  if (cleaned.includes("internal") || cleaned.includes("team") || cleaned.includes("manager")) {
    return "internal";
  }
  return "customer";
}

export const DraftEmailSchema = z.object({
  to: z.string().nullable().default(null),
  cc: z.string().nullable().default(null),
  subject: z.string(),
  body: z.string(),
  audience: z.preprocess(normalizeEmailAudience, DraftEmailAudienceEnum).default("customer"),
});
export type DraftEmail = z.infer<typeof DraftEmailSchema>;

export const ShopifyErrorInfoSchema = z.object({
  code: z.string(),
  message: z.string(),
  reauthRequired: z.boolean().optional().default(false),
  status: z.number().nullable().optional(),
  requestId: z.string().nullable().optional(),
});
export type ShopifyErrorInfoDto = z.infer<typeof ShopifyErrorInfoSchema>;

export const TicketAnalysisResultSchema = z.object({
  ticketId: z.string(),
  decision: TicketDecisionSchema,
  confidence: z.number().min(0).max(1),
  extractedOrderNumber: z.string().nullable(),
  extractedCustomerEmail: z.string().nullable(),
  order: ShopifyOrderSummarySchema.nullable(),
  shopifyError: ShopifyErrorInfoSchema.nullable().optional().default(null),
  summary: z.string(),
  suggestedReply: z.string(),
  issue: TicketIssueDetailsSchema.nullable(),
  todos: z.array(EmailTodoItemSchema).optional().default([]),
  notionTodoUrls: z.array(z.string()).optional().default([]),
  draftEmail: DraftEmailSchema.nullable().optional().default(null),
  emailDraftId: z.string().nullable().optional().default(null),
  emailDraftUrl: z.string().nullable().optional().default(null),
  notionTrackerUrl: z.string().nullable().optional(),
  notionAnalysisUrl: z.string().nullable().optional(),
});
export type TicketAnalysisResult = z.infer<typeof TicketAnalysisResultSchema>;

export const EmailAttachmentSchema = z.object({
  filename: z.string().min(1),
  mimeType: z.string().min(1).default("image/jpeg"),
  dataUrl: z.string().min(1),
});
export type EmailAttachment = z.infer<typeof EmailAttachmentSchema>;

export function parseAttachmentDataUrl(attachment: EmailAttachment): {
  filename: string;
  mimeType: string;
  base64: string;
} | null {
  const raw = attachment.dataUrl.trim();
  if (!raw) return null;

  const match = raw.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  const mimeType = (match?.[1] || attachment.mimeType || "image/jpeg").trim();
  const base64 = (match ? match[2] : raw).replace(/\s+/g, "");
  if (!base64) return null;

  const safeName = attachment.filename
    .replace(/[\r\n"\\/]+/g, "_")
    .trim();

  return {
    filename: safeName || "attachment.jpg",
    mimeType,
    base64,
  };
}

export function dataUrlsToEmailAttachments(
  dataUrls: string[],
  prefix = "ticket-image",
): EmailAttachment[] {
  const out: EmailAttachment[] = [];
  for (let i = 0; i < dataUrls.length; i++) {
    const dataUrl = dataUrls[i];
    if (!dataUrl || !dataUrl.startsWith("data:")) continue;
    const mimeMatch = dataUrl.match(/^data:([^;,]+);base64,/i);
    const mimeType = (mimeMatch?.[1] || "image/jpeg").toLowerCase();
    const ext = mimeType.includes("png")
      ? "png"
      : mimeType.includes("webp")
        ? "webp"
        : mimeType.includes("gif")
          ? "gif"
          : "jpg";
    out.push({
      filename: `${prefix}-${i + 1}.${ext}`,
      mimeType,
      dataUrl,
    });
  }
  return out;
}

export const CreateEmailDraftSchema = z.object({
  to: z.string().min(1),
  cc: z.string().optional(),
  subject: z.string().min(1),
  text: z.string().min(1),
  attachments: z.array(EmailAttachmentSchema).max(10).optional(),
});
export type CreateEmailDraftInput = z.infer<typeof CreateEmailDraftSchema>;

export const ExecuteTicketActionSchema = z.object({
  ticketId: z.string().min(1),
  action: z.enum(["knock_warehouse", "log_issue_only", "mark_resolved"]),
  orderNumber: z.string().nullable().optional(),
  customerEmail: z.string().nullable().optional(),
  subject: z.string().optional(),
  issue: TicketIssueDetailsSchema.optional(),
  warehouseNotes: z.string().optional(),
  attachments: z.array(EmailAttachmentSchema).max(10).optional(),
});
export type ExecuteTicketAction = z.infer<typeof ExecuteTicketActionSchema>;

export const ExecuteTicketActionResponseSchema = z.object({
  ok: z.boolean(),
  notionIssueUrl: z.string().nullable(),
  warehouseEmailSent: z.boolean(),
  message: z.string(),
});
export type ExecuteTicketActionResponse = z.infer<
  typeof ExecuteTicketActionResponseSchema
>;

export const DailyMetricsSchema = z.object({
  date: z.string(),
  ticketsAnalyzed: z.number(),
  autoDraftedResolved: z.number(),
  warehouseKnocked: z.number(),
  issuesLogged: z.number(),
  emailsScanned: z.number(),
  todosCreated: z.number(),
});
export type DailyMetrics = z.infer<typeof DailyMetricsSchema>;

export type AnalyzeStepId =
  | "read_zendesk"
  | "extract_hints"
  | "query_shopify"
  | "ai_triage"
  | "sync_notion"
  | "complete";

export type AnalyzeStepStatus = "running" | "done" | "warning" | "error";

export interface AnalyzeProgressEvent {
  type: "progress";
  step: AnalyzeStepId;
  status: AnalyzeStepStatus;
  detail: string;
  elapsedMs?: number;
}

export type AnalyzeStreamEvent =
  | AnalyzeProgressEvent
  | { type: "result"; data: TicketAnalysisResult }
  | { type: "error"; error: string };
