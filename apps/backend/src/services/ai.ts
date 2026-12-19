import OpenAI from "openai";
import { z } from "zod";
import {
  DraftEmailSchema,
  EmailTodoItemSchema,
  IssueCategorySchema,
  PrioritySchema,
  TicketDecisionSchema,
  type DailyMetrics,
  type EmailTodoItem,
  type ShopifyOrderSummary,
  type ZendeskTicketPayload,
} from "@express-supports/shared";
import { env } from "../config/env.js";
import { buildStorePolicyPrompt } from "../config/supportPolicy.js";
import { buildWarehouseDirectoryPrompt } from "../config/warehouseContacts.js";
import type { CustomerHistoryEntry } from "../db/postgres.js";

const ExtractionOutputSchema = z.object({
  orderNumber: z.string().nullable(),
  customerEmail: z.string().nullable(),
});

function normalizeConfidence(val: unknown): number {
  const num = typeof val === "number" ? val : Number(val);
  if (Number.isNaN(num)) return 0.8;
  const scaled = num > 1 ? num / 100 : num;
  return Math.max(0, Math.min(1, scaled));
}

function normalizeIssueCategory(
  val: unknown,
): z.infer<typeof IssueCategorySchema> {
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "packaging" || s.includes("packag") || s.includes("box")) return "Packaging";
  if (
    s === "delivery" ||
    s.includes("deliver") ||
    s.includes("ship") ||
    s.includes("track") ||
    s.includes("unfulfill") ||
    s.includes("stuck") ||
    s.includes("delay") ||
    s.includes("lost") ||
    s.includes("transit") ||
    s.includes("carrier") ||
    s.includes("awaiting")
  ) {
    return "Delivery";
  }
  if (s === "missing item" || s.includes("missing") || s.includes("short")) {
    return "Missing Item";
  }
  if (
    s === "damaged" ||
    s.includes("damag") ||
    s.includes("defect") ||
    s.includes("broken") ||
    s.includes("torn")
  ) {
    return "Damaged";
  }
  if (s === "wrong item" || s.includes("wrong") || s.includes("incorrect")) {
    return "Wrong Item";
  }
  return "Other";
}

function normalizePriority(val: unknown): z.infer<typeof PrioritySchema> {
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "high" || s === "urgent" || s === "critical") return "High";
  if (s === "low") return "Low";
  return "Medium";
}

function normalizeDecision(val: unknown): z.infer<typeof TicketDecisionSchema> {
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "resolve" || s === "resolved") return "resolve";
  if (s.includes("warehouse") || s.includes("escalat")) return "knock_warehouse";
  return "needs_review";
}

const TicketTriageOutputSchema = z.object({
  decision: z.preprocess(normalizeDecision, TicketDecisionSchema),
  confidence: z.preprocess(normalizeConfidence, z.number().min(0).max(1)),
  summary: z.string(),
  suggestedReply: z.string(),
  issue: z
    .object({
      category: z.preprocess(normalizeIssueCategory, IssueCategorySchema),
      reason: z.string(),
      priority: z.preprocess(normalizePriority, PrioritySchema),
    })
    .nullable()
    .default(null),
  todos: z
    .array(
      EmailTodoItemSchema.extend({
        priority: z.preprocess(normalizePriority, PrioritySchema),
      }),
    )
    .max(6)
    .optional()
    .default([]),
  draftEmail: DraftEmailSchema.nullable().optional().default(null),
});

const EmailTodosOutputSchema = z.object({
  todos: z.array(EmailTodoItemSchema),
});

function sanitizeJsonControlChars(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const code = input.charCodeAt(i);

    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (code === 0x0a) {
        out += "\\n";
        continue;
      }
      if (code === 0x0d) {
        out += "\\r";
        continue;
      }
      if (code === 0x09) {
        out += "\\t";
        continue;
      }
      if (code < 0x20) {
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') {
        inString = true;
      }
      out += ch;
    }
  }

  return out.replace(/,\s*([}\]])/g, "$1");
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    const slice =
      firstBrace !== -1 && lastBrace > firstBrace
        ? candidate.slice(firstBrace, lastBrace + 1)
        : candidate;
    try {
      return JSON.parse(slice);
    } catch {
      try {
        return JSON.parse(sanitizeJsonControlChars(slice));
      } catch {
        throw new Error(`Model did not return valid JSON: ${trimmed.slice(0, 200)}`);
      }
    }
  }
}

function extractCustomerFirstName(
  ticket: ZendeskTicketPayload,
  order: ShopifyOrderSummary | null,
): string | null {
  const rawName = (order?.customerName || ticket.customerName || "").trim();
  if (!rawName || rawName.includes("@")) return null;
  const first = rawName.split(/\s+/)[0]?.replace(/[^a-zA-Z'-]/g, "") ?? "";
  if (!first || /^(unknown|customer|user|guest)$/i.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function formatEmailWithSignOff(
  rawReply: string,
  signOff: string,
  customerFirstName: string | null = null,
): string {
  let text = rawReply
    .replace(/\r\n/g, "\n")
    .replace(/\\n/g, "\n")
    .trim();

  if (!text) {
    const greeting = customerFirstName ? `Hi ${customerFirstName},` : "Hi there,";
    return `${greeting}\n\nThank you for reaching out to ${env.BRAND_NAME}.\n\n${signOff}`;
  }

  // Strip only genuine trailing sign-offs so closing sentences like "Thank you..." or "Thanks for..." stay intact
  text = text
    .replace(
      /(?:\n+|(?<=[.!?])\s+)(?:(?:best|warm|kind)\s+regards|regards|sincerely)[,!]*\s*(?:\n[\s\S]*)?$/i,
      "",
    )
    .replace(/\n+(?:best|thanks|thank\s+you)[,!]*\s*(?:\n[\s\S]{0,120})?$/i, "")
    .trim();

  // Separate opening greeting onto its own paragraph
  text = text.replace(
    /^((?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))[^,\n]{0,60},)\s+([a-z]?)/i,
    (_m, greetingPart: string, nextChar: string) =>
      `${greetingPart}\n\n${nextChar ? nextChar.toUpperCase() : ""}`,
  );

  if (
    signOff.includes("Customer Support") &&
    !/^(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))\b/i.test(text)
  ) {
    const greeting = customerFirstName ? `Hi ${customerFirstName},` : "Hi there,";
    text = `${greeting}\n\n${text}`;
  }

  // Split dense single-paragraph bodies into clean 2-sentence paragraphs
  const parts = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const normalizedParagraphs: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const block = parts[i];
    if (i === 0 && /^(hi|hello|hey|dear|good\s+)/i.test(block) && block.length < 70) {
      normalizedParagraphs.push(block);
      continue;
    }

    if (!block.includes("\n")) {
      const sentences = block.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
      if (sentences.length >= 3) {
        for (let s = 0; s < sentences.length; s += 2) {
          normalizedParagraphs.push(sentences.slice(s, s + 2).join(" "));
        }
        continue;
      }
    }

    normalizedParagraphs.push(block);
  }

  return `${normalizedParagraphs.join("\n\n")}\n\n${signOff}`;
}

function formatReplyWithBestRegards(
  rawReply: string,
  customerFirstName: string | null = null,
): string {
  return formatEmailWithSignOff(
    rawReply,
    `Best regards,\nRokon\nHawke & Co. Customer Support Team`,
    customerFirstName,
  );
}

function formatTeamEmail(rawBody: string): string {
  return formatEmailWithSignOff(rawBody, `Thanks,\n${env.AGENT_NAME}`);
}

const FALLBACK_TEXT_MODELS = [
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];

function stripQuotedEmailNoise(text: string): string {
  let cleaned = text.replace(/\r\n/g, "\n").trim();
  if (cleaned.length > 900) {
    cleaned = cleaned
      .replace(/\n-{2,}\s*Original Message\s*-{2,}[\s\S]*$/i, "\n[...quoted thread trimmed...]")
      .replace(/\nOn\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|[A-Z][a-z]{2,8})\b[^\n]{10,120}\bwrote:\s*\n[\s\S]*$/i, "\n[...quoted reply trimmed...]");
  }
  return cleaned;
}

function clampText(text: string, maxChars: number): string {
  const cleaned = stripQuotedEmailNoise(text);
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.72);
  const tail = maxChars - head - 28;
  return `${cleaned.slice(0, head)}\n[...middle trimmed...]\n${cleaned.slice(-Math.max(0, tail))}`;
}

function selectBudgetedMessages(
  messages: ZendeskTicketPayload["messages"],
  maxCount: number,
  maxCharsPerMsg: number,
) {
  if (messages.length <= maxCount) {
    return messages.map((m) => ({
      ...m,
      body: clampText(m.body, maxCharsPerMsg),
    }));
  }

  const keptIndexes = new Set<number>();
  if (messages[0]?.role === "unknown") keptIndexes.add(0);
  const firstCustomerIdx = messages.findIndex((m) => m.role === "customer");
  if (firstCustomerIdx >= 0) keptIndexes.add(firstCustomerIdx);
  else keptIndexes.add(0);

  const recentStart = Math.max(0, messages.length - (maxCount - keptIndexes.size));
  for (let i = recentStart; i < messages.length; i++) {
    keptIndexes.add(i);
  }

  const ordered = Array.from(keptIndexes).sort((a, b) => a - b);
  const result = ordered.map((idx) => ({
    ...messages[idx],
    body: clampText(messages[idx].body, maxCharsPerMsg),
  }));

  const omittedCount = messages.length - ordered.length;
  if (omittedCount > 0) {
    result.splice(1, 0, {
      author: "System Context Note",
      role: "unknown",
      body: `[${omittedCount} older middle message(s) omitted to preserve context accuracy; opening and latest messages are intact.]`,
    });
  }
  return result;
}

function buildBudgetedAiPayload(input: {
  ticket: ZendeskTicketPayload;
  order: ShopifyOrderSummary | null;
  internalHistory: CustomerHistoryEntry[];
  shopifyLookupError: string | null;
  compact?: boolean;
}) {
  const { ticket, order, internalHistory, shopifyLookupError, compact = false } = input;
  const maxMsgs = compact ? 12 : 24;
  const maxMsgChars = compact ? 1100 : 2200;
  const maxPriorTickets = compact ? 2 : 5;
  const maxPriorMsgs = compact ? 4 : 8;
  const maxPriorChars = compact ? 600 : 1000;

  const sortedPrevious = [...(ticket.previousTickets ?? [])]
    .sort((a, b) => Number(Boolean(b.isFollowupSource)) - Number(Boolean(a.isFollowupSource)))
    .slice(0, maxPriorTickets)
    .map((pt) => ({
      ...pt,
      messages: selectBudgetedMessages(pt.messages ?? [], maxPriorMsgs, maxPriorChars),
    }));

  const sideConvs = (ticket.sideConversations ?? [])
    .slice(0, compact ? 2 : 4)
    .map((sc) => ({
      ...sc,
      messages: selectBudgetedMessages(sc.messages ?? [], compact ? 3 : 6, 800),
    }));

  const payloadObj = {
    ...(ticket.customInstruction?.trim()
      ? { agentInstruction: ticket.customInstruction.trim() }
      : {}),
    ticket: {
      ticketId: ticket.ticketId,
      subject: ticket.subject,
      status: ticket.ticketStatus ?? null,
      tags: ticket.ticketTags ?? [],
      customerName: ticket.customerName,
      customerEmail: ticket.customerEmail,
      imageCount: ticket.images?.length ?? 0,
      totalMessagesInThread: ticket.messages.length,
      messages: selectBudgetedMessages(ticket.messages, maxMsgs, maxMsgChars),
      previousTickets: sortedPrevious,
      sideConversations: sideConvs,
      interactionHistoryNotes: (ticket.interactionHistoryNotes ?? []).slice(0, compact ? 6 : 15),
    },
    internalSupportHistory: internalHistory.slice(0, compact ? 3 : 8),
    shopifyOrder: order,
    ...(shopifyLookupError ? { shopifyLookupError } : {}),
  };

  return JSON.stringify(payloadObj);
}

export class NvidiaAiService {
  private client: OpenAI | null;
  private gatewayClient: OpenAI | null;

  constructor() {
    this.gatewayClient =
      env.NEON_AI_GATEWAY_TOKEN && env.NEON_AI_GATEWAY_BASE_URL
        ? new OpenAI({
            apiKey: env.NEON_AI_GATEWAY_TOKEN,
            baseURL: `${env.NEON_AI_GATEWAY_BASE_URL}/v1`,
            timeout: 20000,
          })
        : null;

    this.client = env.NVIDIA_API_KEY
      ? new OpenAI({
          apiKey: env.NVIDIA_API_KEY,
          baseURL: env.NVIDIA_BASE_URL,
          timeout: 20000,
        })
      : null;
  }

  isGatewayConfigured(): boolean {
    return Boolean(this.gatewayClient);
  }

  async listGatewayModels(): Promise<{
    configured: boolean;
    baseUrl: string | null;
    models: Array<{ id: string; owned_by?: string; enabled?: boolean; unavailable_reason?: string }>;
  }> {
    if (!env.NEON_AI_GATEWAY_TOKEN || !env.NEON_AI_GATEWAY_BASE_URL) {
      return { configured: false, baseUrl: null, models: [] };
    }
    const res = await fetch(`${env.NEON_AI_GATEWAY_BASE_URL}/v1/models`, {
      headers: {
        Authorization: `Bearer ${env.NEON_AI_GATEWAY_TOKEN}`,
      },
    });
    if (!res.ok) {
      throw new Error(`AI Gateway /v1/models failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      data?: Array<{
        id: string;
        owned_by?: string;
        enabled?: boolean;
        unavailable_reason?: string;
      }>;
    };
    return {
      configured: true,
      baseUrl: `${env.NEON_AI_GATEWAY_BASE_URL}/v1`,
      models: json.data ?? [],
    };
  }

  private assertClient(): { client: OpenAI; isGateway: boolean } {
    if (this.gatewayClient) {
      return { client: this.gatewayClient, isGateway: true };
    }
    if (this.client) {
      return { client: this.client, isGateway: false };
    }
    throw new Error(
      "Neither NEON_AI_GATEWAY_TOKEN nor NVIDIA_API_KEY is configured. Add one to your .env file.",
    );
  }

  private async chatJson<T>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    imageUrls: string[] = [],
    compactUserPrompt?: string,
  ): Promise<T> {
    const { client: primaryClient, isGateway } = this.assertClient();
    const hasImages = imageUrls.length > 0;
    const primaryModel = isGateway
      ? env.NEON_AI_GATEWAY_MODEL
      : hasImages
        ? env.NVIDIA_VISION_MODEL
        : env.NVIDIA_MODEL;

    const buildUserContent = (promptText: string, includeImgs: boolean) =>
      includeImgs
        ? [
            { type: "text" as const, text: promptText },
            ...imageUrls.slice(0, 4).map((url) => ({
              type: "image_url" as const,
              image_url: { url },
            })),
          ]
        : promptText;

    const buildPayload = (
      model: string,
      includeChatTemplateKwargs: boolean,
      promptText: string,
      includeImgs: boolean,
    ) => ({
      model,
      temperature: 0.1,
      max_tokens: 3000,
      ...(includeChatTemplateKwargs ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      messages: [
        {
          role: "system" as const,
          content: `${systemPrompt}\n\nIMPORTANT: Respond with ONLY a valid JSON object matching the requested schema. Keep all reasoning private — do NOT write chain-of-thought inside JSON string fields.`,
        },
        { role: "user" as const, content: buildUserContent(promptText, includeImgs) },
      ],
    });

    const modelsToTry = isGateway
      ? [primaryModel]
      : Array.from(
          new Set(
            hasImages
              ? [env.NVIDIA_VISION_MODEL, env.NVIDIA_MODEL]
              : [env.NVIDIA_MODEL, ...FALLBACK_TEXT_MODELS],
          ),
        ).filter(Boolean);

    let lastErr: unknown = null;
    if (isGateway) {
      try {
        const res = await primaryClient.chat.completions.create(
          buildPayload(primaryModel, false, userPrompt, hasImages) as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming,
        );
        const content = res.choices[0]?.message?.content?.trim();
        if (content) return schema.parse(extractJsonObject(content));
      } catch (err) {
        lastErr = err;
      }
    }

    const fallbackClient = this.client ?? primaryClient;
    for (let i = 0; i < modelsToTry.length; i++) {
      const model = modelsToTry[i];
      const includeImgs = hasImages && model === env.NVIDIA_VISION_MODEL;
      const promptText = i > 0 && compactUserPrompt ? compactUserPrompt : userPrompt;
      try {
        const res = await fallbackClient.chat.completions.create(
          buildPayload(model, true, promptText, includeImgs) as unknown as OpenAI.ChatCompletionCreateParamsNonStreaming,
        );
        const content = res.choices[0]?.message?.content?.trim();
        if (!content) {
          throw new Error(
            `AI model ${model} returned an empty response (finish_reason=${res.choices[0]?.finish_reason ?? "unknown"}).`,
          );
        }
        return schema.parse(extractJsonObject(content));
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "AI request failed"));
  }

  async extractLookupHints(
    ticket: ZendeskTicketPayload,
  ): Promise<{ orderNumber: string | null; customerEmail: string | null }> {
    const previousText = (ticket.previousTickets ?? []).flatMap((pt) => [
      pt.subject,
      ...(pt.messages ?? []).map((m) => m.body),
    ]);
    const sideText = (ticket.sideConversations ?? []).flatMap((sc) => [
      sc.subject,
      ...(sc.messages ?? []).map((m) => m.body),
    ]);
    const combined = ticket.messages
      .map((m) => m.body)
      .concat(
        ticket.subject,
        ticket.orderNumberHint ?? "",
        ...previousText,
        ...sideText,
        ...(ticket.interactionHistoryNotes ?? []),
      )
      .join(" ");

    const regexOrder =
      combined.match(/order\s*#?\s*([0-9]{4,8})\b/i) ||
      combined.match(/#([0-9]{4,8})\b/);

    const fallbackOrder = ticket.orderNumberHint?.trim() || regexOrder?.[1] || null;
    const fallbackEmail = ticket.customerEmail?.trim() || null;

    // Fast path: skip an extra LLM round-trip whenever DOM/regex already found a lookup key
    if (fallbackOrder || fallbackEmail || !this.client) {
      return { orderNumber: fallbackOrder, customerEmail: fallbackEmail };
    }

    try {
      const result = await this.chatJson(
        "Extract the Shopify order number (digits only or with #, e.g. #1042) and the customer's email address from the support ticket and any previous ticket history. Return JSON: {\"orderNumber\": string|null, \"customerEmail\": string|null}.",
        JSON.stringify({
          subject: ticket.subject,
          customerEmailHint: ticket.customerEmail ?? null,
          orderNumberHint: ticket.orderNumberHint ?? null,
          messages: ticket.messages.slice(-12),
          previousTickets: (ticket.previousTickets ?? []).slice(0, 3),
        }),
        ExtractionOutputSchema,
      );
      return {
        orderNumber: result.orderNumber ?? fallbackOrder,
        customerEmail: result.customerEmail ?? fallbackEmail,
      };
    } catch {
      return { orderNumber: fallbackOrder, customerEmail: fallbackEmail };
    }
  }

  async triageTicket(
    ticket: ZendeskTicketPayload,
    order: ShopifyOrderSummary | null,
    internalHistory: CustomerHistoryEntry[] = [],
    shopifyLookupError: string | null = null,
  ): Promise<z.output<typeof TicketTriageOutputSchema>> {
    const systemPrompt = `You are an e-commerce support automation specialist for ${env.BRAND_NAME}.
Analyze the customer's Zendesk ticket alongside the live Shopify order record (if found).

${buildStorePolicyPrompt()}

${buildWarehouseDirectoryPrompt()}

Decision rules:
1. "resolve": Use when the inquiry can be answered directly from Shopify order or store playbooks without warehouse intervention — including ALL sizing/fit complaints, changed mind / mood changes, possible mislabeled garment sizing issues where the bottom line is offering Refund vs. Exchange, within-window returns, past-15-day courtesy Store Credit / ${env.EXCHANGE_PROMO_CODE} exchange offers, tracking numbers/URLs, or already REFUNDED / PARTIALLY_REFUNDED orders. Set "draftEmail": null and draft a clear, ready-to-send customer reply.
2. "knock_warehouse": STRICTLY for warehouse fulfillment/shipping/picking/packing execution problems ONLY — such as stuck unfulfilled/label past normal dispatch, missing item, wrong SKU/product packed in box, physical transit damage, packaging issue, or marked-delivered-not-received. NEVER use "knock_warehouse" for sizing, fit, changed mind, mood change, or customer preference.
   - For "knock_warehouse", the suggestedReply MUST politely let the customer know that we are checking with our warehouse team right now and will follow up with an update shortly.
   - You MUST populate "issue" with:
     - category: MUST be one of these exact strings ONLY: "Packaging", "Delivery", "Missing Item", "Damaged", "Wrong Item", "Other" (use "Delivery" for stuck shipments, unfulfilled orders, carrier delays, or lost packages — NEVER invent snake_case values like "stuck_shipment")
     - reason: concise factual explanation including what went wrong and relevant line items/tracking
     - priority: "High" (damaged, wrong/missing item, lost/stuck delivery, urgent/angry customer), "Medium" (packaging complaint or minor delay), or "Low"
3. "needs_review": Use when the order cannot be located, Shopify order lookup is unavailable ("shopifyLookupError" is non-null), the request is ambiguous, or involves complex refunds/chargebacks/fraud requiring human judgment. Still provide a helpful draft reply asking for clarification if needed. If "shopifyLookupError" is present, NEVER tell the customer their order could not be found in our system — draft a helpful reply without fabricating order details and note in "summary" that Shopify lookup was temporarily unavailable.
3b. BOTTOM LINE & POINT OF ACTION (MANDATORY):
   - Always state the clear **Point of Action** in "summary" (format: "<1 factual sentence>. Point of Action: <exact agent next step, e.g. 'Ask customer if they want a Refund or Exchange (NATHAN10) — no warehouse contact needed'>").
   - For ANY return/sizing/mood-change/mislabeled garment request, the bottom line for the customer is: **Do they want a Refund or an Exchange?** Clearly offer Refund (or Store Credit past 15 days) vs. Exchange (${env.EXCHANGE_PROMO_CODE}) and ask which one they want.
4. IMAGES: If images are attached from the customer/ticket, inspect every image carefully (check for damage, defects, wrong item/color/size, packaging condition, shipping labels, or jacket & inside tag/label verification photos) and explicitly reflect what you see in "summary", "issue.reason", and "suggestedReply".
4b. PREVIOUS HISTORY, LARGE THREADS & AGENT INSTRUCTIONS (MANDATORY — DO NOT MISS ANY CONTEXT):
   - Carefully read the ENTIRE current ticket thread from the earliest message to the latest (including internal notes marked "isInternal": true), ALL "previousTickets" (especially any ticket marked "isFollowupSource": true), ALL "sideConversations", "interactionHistoryNotes", and "internalSupportHistory".
   - If middle messages were trimmed for length, rely strictly on the visible opening, recent messages, and verified Shopify order data — NEVER guess or hallucinate unverified facts.
   - AGENT INSTRUCTION PRIORITY: If "agentInstruction" is present in the input JSON, follow the agent's explicit instruction closely when deciding the tone, offer, or next step in "suggestedReply" and "summary" (while still keeping verified Shopify facts accurate).
   - Carry forward all prior context: what the customer already sent or asked, what our team previously promised or confirmed, prior refunds/replacements, and whether the warehouse was already contacted.
   - NEVER re-ask for information, order numbers, or photos the customer already provided earlier in this ticket or in a previous ticket.
   - Keep internal notes ("isInternal": true), "sideConversations", and "internalSupportHistory" private — use them for accuracy and continuity, never expose raw internal notes or warehouse email threads to the customer.
5. HUMANIZED ENGLISH, SELF-CHECK & COMPLETE CLOSURE (MANDATORY):
   - Write like a real, helpful support teammate reading the email aloud before hitting Send — natural, warm, clear, and conversational.
   - Start "suggestedReply" by addressing the customer by first name ("Hi <First Name>," if known, else "Hi there,").
   - SELF-CHECK BEFORE OUTPUTTING: Read your entire "suggestedReply" end-to-end. Does it make total sense? Does it actually answer what the customer asked and give them a clear alternative or next step?
   - NEVER write robotic AI templates or empty promises like "I've located your order", "which has now passed", "I can provide details on our refund policy", "next steps for your request", "Rest assured", "I understand your frustration", "I apologize for any inconvenience caused", "Please note that", "Thank you for your patience and understanding", "Kindly be advised", or "Feel free to reach out". Give the actual facts, options, address, or discount code directly.
   - PAST RETURN WINDOW RULE: If the order was delivered more than 15 days ago and the customer asks for a return/exchange, NEVER just say the window closed or leave them without an alternative. Explain kindly that our 15-day standard refund window has passed, then immediately offer Store Credit or an Exchange (with our 10% code ${env.EXCHANGE_PROMO_CODE}) as long as the item is unworn with original tags and packaging, and include the return warehouse address so they can take action right away.
   - COMPLETE CLOSURE: Every "suggestedReply" MUST end with a clear closing sentence telling the customer what happens next or what to reply with (e.g., "Just let me know which option works best for you, and once you ship it back please send over the tracking number."), followed by a blank line and:
Best regards,
Rokon
Hawke & Co. Customer Support Team
   - ACCURACY FIRST: State ONLY verified facts directly from the ticket or Shopify order (order #, tracking #, carrier status, stock, refund status). Never guess or invent details.
   - PHOTO RULE (STRICT): NEVER ask for photos unless the product is damaged/defective or the wrong item/wrong color.
   - Keep "suggestedReply" concise and natural (3–5 short sentences, ~55–120 words, or slightly longer only when sharing the full return address and return instructions cleanly) and "draftEmail.body" short and direct (2–4 sentences, ~40–85 words). Never ramble and never repeat the customer's full story.
   - OUT-OF-STOCK RULE (MANDATORY): Check each ordered line item's "stock.available" at "${env.SHOPIFY_STOCK_LOCATION}". Whenever an ordered item shows 0 in stock (available === 0), you MUST explicitly mention that the item/SKU is currently out of stock (0 available at ${env.SHOPIFY_STOCK_LOCATION}) in "draftEmail.body", "summary", and "todos" — and never promise an immediate reshipment of an out-of-stock item.
6. ACTIONABLE TODO LIST ("todos"):
   - Create a targeted todo list (1–4 short, imperative action items) based on your triage verdict, Shopify order, ${env.SHOPIFY_STOCK_LOCATION} stock, and delivery status:
     - For "knock_warehouse": e.g. follow up with warehouse on the order/tracking, note if ${env.SHOPIFY_STOCK_LOCATION} stock is 0 (flag refund/cancellation instead of reshipment), and update customer once warehouse replies.
     - For "needs_review": e.g. verify order/refund/claim eligibility and send final confirmation to customer.
     - For "resolve": include a todo ONLY if a real follow-up is needed (e.g. monitor return tracking); otherwise return [].
   - Set "reference" to "Ticket #<ticketId> / Order <orderNumber>" (or "Ticket #<ticketId>") and keep "notes" to 1 concise factual line.
7. TARGETED INTERNAL DRAFT EMAIL ("draftEmail"):
   - ONLY create a "draftEmail" for internal / warehouse team communication (NEVER create a "draftEmail" for a customer — customer replies go ONLY in "suggestedReply").
   - If decision is "knock_warehouse" (or internal/warehouse coordination is required): set "audience": "warehouse" (or "internal"), pick the exact "to" and "cc" from the Warehouse Email Directory above (CA vs NJ vs Returns vs Leadership, ALWAYS including the mandatory CCs), a crisp subject like "Order <orderNumber> (Ticket #<ticketId>) — <short issue>", and write the body in this exact concise natural style:
     Hi Team,

     <Customer Name>'s Order <orderNumber> (Ticket #<ticketId>) <exact delivery/order issue and duration; if ${env.SHOPIFY_STOCK_LOCATION} stock is 0, explicitly state that <item/SKU> is currently out of stock (0 at ${env.SHOPIFY_STOCK_LOCATION})>. <1 short sentence on what the customer is requesting.>

     <1 short direct sentence stating the exact action needed from the team, e.g. confirm warehouse handoff/shipping update or arrange cancellation and refund.>

     Tracking: <tracking number>   (include this single line ONLY if a tracking number exists)

     Thanks,
     ${env.AGENT_NAME}
   - If decision is "resolve" or "needs_review" and no internal/warehouse email is needed: set "draftEmail": null.

Return ONLY JSON matching:
{
  "decision": "resolve" | "knock_warehouse" | "needs_review",
  "confidence": number (0..1),
  "summary": string (1 factual sentence + "Point of Action: <exact agent next step>" — NEVER put reasoning/monologue here),
  "suggestedReply": string,
  "issue": { "category": "Packaging" | "Delivery" | "Missing Item" | "Damaged" | "Wrong Item" | "Other", "reason": string, "priority": "High" | "Medium" | "Low" } | null,
  "todos": [
    {
      "task": string (short imperative action),
      "priority": "High" | "Medium" | "Low",
      "dueDate": string | null (YYYY-MM-DD if implied, else null),
      "reference": string,
      "notes": string (1 short factual line)
    }
  ],
  "draftEmail": {
    "audience": "warehouse" | "internal",
    "to": string | null,
    "cc": string | null,
    "subject": string,
    "body": string
  } | null
}`;

    const standardPayload = buildBudgetedAiPayload({
      ticket,
      order,
      internalHistory,
      shopifyLookupError,
      compact: false,
    });
    const compactPayload = buildBudgetedAiPayload({
      ticket,
      order,
      internalHistory,
      shopifyLookupError,
      compact: true,
    });

    const result = await this.chatJson(
      systemPrompt,
      standardPayload.length > 32000 ? compactPayload : standardPayload,
      TicketTriageOutputSchema,
      ticket.images ?? [],
      compactPayload,
    );

    const customerFirstName = extractCustomerFirstName(ticket, order);

    // Never create email drafts for customers; Draft Email is strictly for internal/warehouse use
    const formattedDraftEmail =
      result.draftEmail && result.draftEmail.audience !== "customer"
        ? {
            ...result.draftEmail,
            body: formatTeamEmail(result.draftEmail.body),
          }
        : null;

    return {
      ...result,
      suggestedReply: formatReplyWithBestRegards(
        result.suggestedReply,
        customerFirstName,
      ),
      draftEmail: formattedDraftEmail,
    };
  }

  async extractTodosFromEmail(email: {
    sender: string;
    subject: string;
    body: string;
    receivedAt: string;
  }): Promise<EmailTodoItem[]> {
    const systemPrompt = `You extract personal action items (todos) for a store support manager from incoming emails.
Ignore marketing newsletters, automated spam, or pure FYI receipts with no action required (return {"todos": []}).
If the email requires follow-up, approval, vendor/warehouse coordination, or a reply, extract concise actionable todos.
Return ONLY JSON:
{
  "todos": [
    {
      "task": string (short imperative action),
      "priority": "High" | "Medium" | "Low",
      "dueDate": string | null (YYYY-MM-DD if implied, else null),
      "reference": string (sender + subject or ID),
      "notes": string (context needed to act)
    }
  ]
}`;

    const parsed = await this.chatJson(
      systemPrompt,
      JSON.stringify(email),
      EmailTodosOutputSchema,
    );
    return parsed.todos;
  }

  async summarizeDay(
    metrics: DailyMetrics,
    ticketSummaries: string[],
  ): Promise<string> {
    if ((!this.gatewayClient && !this.client) || ticketSummaries.length === 0) {
      return `Processed ${metrics.ticketsAnalyzed} tickets (${metrics.autoDraftedResolved} resolved, ${metrics.warehouseKnocked} warehouse escalations, ${metrics.issuesLogged} Notion issues) and scanned ${metrics.emailsScanned} emails (${metrics.todosCreated} todos).`;
    }

    const { client, isGateway } = this.assertClient();
    const res = await client.chat.completions.create({
      model: isGateway ? env.NEON_AI_GATEWAY_MODEL : env.NVIDIA_MODEL,
      temperature: 0.2,
      max_tokens: 300,
      messages: [
        {
          role: "system",
          content:
            "Write a concise 3-4 sentence daily support operations summary highlighting key packaging/delivery patterns and workload.",
        },
        {
          role: "user",
          content: JSON.stringify({ metrics, ticketSummaries }),
        },
      ],
    });
    return (
      res.choices[0]?.message?.content?.trim() ||
      `Processed ${metrics.ticketsAnalyzed} tickets and ${metrics.emailsScanned} emails.`
    );
  }
}
