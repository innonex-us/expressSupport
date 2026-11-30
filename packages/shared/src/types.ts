import { z } from "zod";

export const IssueCategorySchema = z.enum([
  "Packaging",
  "Delivery",
  "Missing Item",
  "Damaged",
  "Wrong Item",
  "Other",
]);
export type IssueCategory = z.infer<typeof IssueCategorySchema>;

export const PrioritySchema = z.enum(["High", "Medium", "Low"]);
export type Priority = z.infer<typeof PrioritySchema>;

export const TicketDecisionSchema = z.enum([
  "resolve",
  "knock_warehouse",
  "needs_review",
]);
export type TicketDecision = z.infer<typeof TicketDecisionSchema>;

export const ZendeskMessageSchema = z.object({
  author: z.string(),
  role: z.enum(["customer", "agent", "unknown"]).default("unknown"),
  body: z.string(),
  timestamp: z.string().optional(),
});
export type ZendeskMessage = z.infer<typeof ZendeskMessageSchema>;

export const ZendeskTicketPayloadSchema = z.object({
  ticketId: z.string().min(1),
  subject: z.string().default(""),
  customerEmail: z.string().optional(),
  customerName: z.string().optional(),
  orderNumberHint: z.string().optional(),
  messages: z.array(ZendeskMessageSchema).min(1),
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

export const DraftEmailSchema = z.object({
  to: z.string().nullable().default(null),
  cc: z.string().nullable().default(null),
  subject: z.string(),
  body: z.string(),
  audience: z.enum(["warehouse", "customer", "internal"]).default("customer"),
});
export type DraftEmail = z.infer<typeof DraftEmailSchema>;

export const TicketAnalysisResultSchema = z.object({
  ticketId: z.string(),
  decision: TicketDecisionSchema,
  confidence: z.number().min(0).max(1),
  extractedOrderNumber: z.string().nullable(),
  extractedCustomerEmail: z.string().nullable(),
  order: ShopifyOrderSummarySchema.nullable(),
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

export const CreateEmailDraftSchema = z.object({
  to: z.string().min(1),
  cc: z.string().optional(),
  subject: z.string().min(1),
  text: z.string().min(1),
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

export type AnalyzeStepStatus = "running" | "done" | "error";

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
