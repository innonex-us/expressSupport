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
import type { CustomerHistoryEntry } from "../db/neonStore.js";
import {
  buildStorePolicyPrompt,
  buildWarehouseDirectoryPrompt,
  type WorkerRuntimeConfig,
} from "../config.js";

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

const NormalizedPrioritySchema = z.preprocess(normalizePriority, PrioritySchema);

const NormalizedTodoSchema = z.object({
  task: z.string(),
  priority: NormalizedPrioritySchema,
  dueDate: z.string().nullable().optional().default(null),
  reference: z.string().optional().default(""),
  notes: z.string().optional().default(""),
});

const NormalizedDraftEmailSchema = DraftEmailSchema.extend({
  audience: z.preprocess((v) => {
    const s = String(v ?? "").trim().toLowerCase();
    if (s === "warehouse") return "warehouse";
    if (s === "internal") return "internal";
    return "customer";
  }, z.enum(["warehouse", "customer", "internal"])),
});

const TicketTriageOutputSchema = z.object({
  decision: z.preprocess(normalizeDecision, TicketDecisionSchema),
  confidence: z.preprocess(normalizeConfidence, z.number().min(0).max(1)),
  summary: z.string(),
  suggestedReply: z.string(),
  issue: z
    .object({
      category: z.preprocess(normalizeIssueCategory, IssueCategorySchema),
      reason: z.string(),
      priority: NormalizedPrioritySchema,
    })
    .nullable()
    .default(null),
  todos: z.array(NormalizedTodoSchema).max(6).optional().default([]),
  draftEmail: NormalizedDraftEmailSchema.nullable().optional().default(null),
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
  brandName: string,
  signOff: string,
  customerFirstName: string | null = null,
): string {
  let text = rawReply.replace(/\r\n/g, "\n").replace(/\\n/g, "\n").trim();

  if (!text) {
    const greeting = customerFirstName ? `Hi ${customerFirstName},` : "Hi there,";
    return `${greeting}\n\nThank you for reaching out to ${brandName}.\n\n${signOff}`;
  }

  // Strip only genuine trailing sign-off lines so closing sentences like "Thank you..." or "Thanks for..." stay intact
  text = text
    .replace(
      /(?:\n+|(?<=[.!?])\s+)(?:(?:best|warm|kind)\s+regards|regards|sincerely)[,!]*\s*(?:\n[\s\S]*)?$/i,
      "",
    )
    .replace(/\n+(?:best|thanks|thank\s+you)[,!]*\s*(?:\n[\s\S]{0,120})?$/i, "")
    .trim();

  text = text.replace(
    /^((?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))[^,\n]{0,60},)\s+([a-z]?)/i,
    (_m, greetingPart: string, nextChar: string) =>
      `${greetingPart}\n\n${nextChar ? nextChar.toUpperCase() : ""}`,
  );

  // Ensure customer-facing replies start with a personal first-name greeting when available
  if (
    signOff.includes("Customer Support") &&
    !/^(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))\b/i.test(text)
  ) {
    const greeting = customerFirstName ? `Hi ${customerFirstName},` : "Hi there,";
    text = `${greeting}\n\n${text}`;
  }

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

const FALLBACK_TEXT_MODELS = [
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];

function stripQuotedEmailNoise(text: string): string {
  let cleaned = text.replace(/\r\n/g, "\n").trim();
  // Trim common email reply-chain boilerplate if message is long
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

  // Always keep: ticket fields (if first), opening customer message, and most recent messages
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

export class WorkerAiService {
  constructor(private readonly cfg: WorkerRuntimeConfig) {}

  private async chatCompletion(input: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imageUrls?: string[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<string> {
    if (!this.cfg.nvidiaApiKey) {
      throw new Error("NVIDIA_API_KEY secret is not configured on the Worker.");
    }

    const hasImages = Boolean(input.imageUrls && input.imageUrls.length > 0);
    const userContent = hasImages
      ? [
          { type: "text", text: input.userPrompt },
          ...(input.imageUrls ?? []).slice(0, 4).map((url) => ({
            type: "image_url",
            image_url: { url },
          })),
        ]
      : input.userPrompt;

    const baseUrl = this.cfg.nvidiaBaseUrl.replace(/\/+$/, "");
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.cfg.nvidiaApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        temperature: input.temperature ?? 0.1,
        max_tokens: input.maxTokens ?? 2500,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: input.systemPrompt },
          { role: "user", content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(22000),
    });

    if (!res.ok) {
      throw new Error(`NVIDIA API error (${res.status}): ${await res.text()}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new Error(
        `AI model ${input.model} returned empty content (finish_reason=${json.choices?.[0]?.finish_reason ?? "unknown"}).`,
      );
    }
    return content;
  }

  private async chatJson<T>(
    systemPrompt: string,
    userPrompt: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    imageUrls: string[] = [],
    compactUserPrompt?: string,
  ): Promise<T> {
    const hasImages = imageUrls.length > 0;
    const primaryModel = hasImages ? this.cfg.nvidiaVisionModel : this.cfg.nvidiaModel;
    const candidates = hasImages
      ? [primaryModel, this.cfg.nvidiaModel]
      : [primaryModel, ...FALLBACK_TEXT_MODELS];
    const uniqueModels = Array.from(new Set(candidates.filter(Boolean)));

    const wrappedSystem = `${systemPrompt}\n\nIMPORTANT: Respond with ONLY a valid JSON object matching the requested schema. Keep all reasoning private — do NOT write chain-of-thought inside JSON string fields.`;

    let lastErr: unknown = null;
    for (let i = 0; i < uniqueModels.length; i++) {
      const model = uniqueModels[i];
      const useImages = hasImages && model === this.cfg.nvidiaVisionModel ? imageUrls : [];
      const promptToUse = i > 0 && compactUserPrompt ? compactUserPrompt : userPrompt;
      try {
        const content = await this.chatCompletion({
          model,
          systemPrompt: wrappedSystem,
          userPrompt: promptToUse,
          imageUrls: useImages,
          maxTokens: 3000,
          temperature: 0.1,
        });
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

    if (fallbackOrder || fallbackEmail || !this.cfg.nvidiaApiKey) {
      return { orderNumber: fallbackOrder, customerEmail: fallbackEmail };
    }

    try {
      const result = await this.chatJson(
        'Extract the Shopify order number and customer email from the support ticket and any previous ticket history. Return JSON: {"orderNumber": string|null, "customerEmail": string|null}.',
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
    const systemPrompt = `You are an e-commerce support automation specialist for ${this.cfg.brandName}.
Analyze the customer's Zendesk ticket alongside the live Shopify order record (if found).

${buildStorePolicyPrompt(this.cfg)}

${buildWarehouseDirectoryPrompt()}

Decision rules:
1. "resolve": Inquiry can be answered directly from Shopify order / store playbooks without warehouse intervention — including ALL sizing/fit issues, changed mind / mood changes, mislabeled garment size complaints where we just need to offer Refund vs. Exchange, within-window returns, past-15-day courtesy Store Credit / ${this.cfg.exchangePromoCode} exchange offers, normal delivery/tracking updates, or already REFUNDED / PARTIALLY_REFUNDED orders. Set "draftEmail": null.
2. "knock_warehouse": STRICTLY for warehouse fulfillment/shipping/picking/packing execution problems ONLY (stuck unfulfilled/label past normal dispatch, missing item, wrong SKU/product packed in box, physical transit damage, marked-delivered-not-received, or return receipt confirmation). NEVER use "knock_warehouse" for sizing, fit, changed mind, mood change, or customer preference.
   - Tell customer we are checking with our warehouse team right now and will follow up shortly.
   - Populate "issue" with:
     - category: MUST be one of these exact strings ONLY: "Packaging" | "Delivery" | "Missing Item" | "Damaged" | "Wrong Item" | "Other" (use "Delivery" for stuck shipments, unfulfilled orders, carrier delays, or lost packages — NEVER invent snake_case values like "stuck_shipment")
     - reason: concise factual explanation
     - priority: "High" | "Medium" | "Low"
3. "needs_review": Order not found, Shopify order lookup unavailable ("shopifyLookupError" is non-null), ambiguous request, or complex refund/chargeback/privacy request. If "shopifyLookupError" is present, NEVER tell the customer their order could not be found in our system — draft a helpful reply without fabricating order details and mention in "summary" that Shopify lookup was temporarily unavailable.
3b. BOTTOM LINE & POINT OF ACTION (MANDATORY):
   - Always identify the clear **Point of Action** in "summary" (format: "<1 short factual sentence>. Point of Action: <exact next action for the agent, e.g. 'Ask customer if they want a Refund or Exchange (NATHAN10) — no warehouse knock needed' or 'Knock CA warehouse for unfulfilled SKU'>").
   - For ANY return/sizing/mood-change/mislabeled garment request, the bottom line for the customer is: **Do they want a Refund or an Exchange?** Clearly present both options (within 15 days: refund vs. ${this.cfg.exchangePromoCode} exchange; past 15 days: Store Credit vs. ${this.cfg.exchangePromoCode} exchange) and ask which one they want.
4. IMAGES: Inspect every attached image carefully and reflect findings in "summary", "issue.reason", and "suggestedReply".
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
   - PAST RETURN WINDOW RULE: If the order was delivered more than 15 days ago and the customer asks for a return/exchange, NEVER just say the window closed or leave them without an alternative. Explain kindly that our 15-day standard refund window has passed, then immediately offer Store Credit or an Exchange (with our 10% code ${this.cfg.exchangePromoCode}) as long as the item is unworn with original tags and packaging, and include the return warehouse address so they can take action right away.
   - COMPLETE CLOSURE: Every "suggestedReply" MUST end with a clear closing sentence telling the customer what happens next or what to reply with (e.g., "Just let me know which option works best for you, and once you ship it back please send over the tracking number."), followed by a blank line and:
Best regards,
Rokon
Hawke & Co. Customer Support Team
   - ACCURACY FIRST: State ONLY verified facts directly from the ticket or Shopify order (order #, tracking #, carrier status, stock, refund status). Never guess or invent details.
   - PHOTO RULE (STRICT): NEVER ask for photos unless the product is damaged/defective or the wrong item/wrong color.
   - Keep "suggestedReply" concise and natural (3–5 short sentences, ~55–120 words, or slightly longer only when sharing the full return address and return instructions cleanly) and "draftEmail.body" short and direct (2–4 sentences, ~40–85 words). No robotic filler.
   - OUT-OF-STOCK RULE (MANDATORY): Check each ordered line item's "stock.available" at "${this.cfg.shopifyStockLocation}". Whenever available === 0, explicitly mention that the item/SKU is out of stock (0 available at ${this.cfg.shopifyStockLocation}) in "draftEmail.body", "summary", and "todos" — never promise an immediate reshipment of an out-of-stock item.
6. ACTIONABLE TODO LIST ("todos"):
   - Create 1–4 short imperative action items based on verdict, order, ${this.cfg.shopifyStockLocation} stock, and delivery status.
7. TARGETED INTERNAL DRAFT EMAIL ("draftEmail"):
   - ONLY create a "draftEmail" for internal / warehouse team communication (NEVER create a "draftEmail" for a customer — customer replies go ONLY in "suggestedReply").
   - If decision is "knock_warehouse" (or internal/warehouse coordination is required): set "audience": "warehouse" (or "internal"), pick exact "to" and "cc" from Warehouse Email Directory above, subject "Order <orderNumber> (Ticket #<ticketId>) — <short issue>", and write in natural prose:
     Hi Team,

     <Customer Name>'s Order <orderNumber> (Ticket #<ticketId>) <exact delivery/order issue and duration; if ${this.cfg.shopifyStockLocation} stock is 0, state that <item/SKU> is out of stock (0 at ${this.cfg.shopifyStockLocation})>. <1 short sentence on what customer requests.>

     <1 short direct sentence stating the exact action needed.>

     Tracking: <tracking number>   (include ONLY if tracking exists)

     Thanks,
     ${this.cfg.agentName}
   - If decision is "resolve" or "needs_review" and no internal/warehouse email is needed: set "draftEmail": null.

Return ONLY valid minified/clean JSON matching:
{
  "decision": "resolve" | "knock_warehouse" | "needs_review",
  "confidence": number (0.0 to 1.0, e.g. 0.95),
  "summary": string (1 factual sentence + "Point of Action: <exact agent next step>" — NEVER put reasoning/monologue here),
  "suggestedReply": string,
  "issue": { "category": "Packaging" | "Delivery" | "Missing Item" | "Damaged" | "Wrong Item" | "Other", "reason": string, "priority": "High" | "Medium" | "Low" } | null,
  "todos": [{ "task": string, "priority": "High"|"Medium"|"Low", "dueDate": string|null, "reference": string, "notes": string }],
  "draftEmail": { "audience": "warehouse"|"internal", "to": string|null, "cc": string|null, "subject": string, "body": string } | null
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
    const customerSignOff = `Best regards,\nRokon\nHawke & Co. Customer Support Team`;
    const teamSignOff = `Thanks,\n${this.cfg.agentName}`;

    // Never create email drafts for customers; Draft Email is strictly for internal/warehouse use
    const internalDraftEmail =
      result.draftEmail && result.draftEmail.audience !== "customer"
        ? {
            ...result.draftEmail,
            body: formatEmailWithSignOff(
              result.draftEmail.body,
              this.cfg.brandName,
              teamSignOff,
            ),
          }
        : null;

    return {
      ...result,
      suggestedReply: formatEmailWithSignOff(
        result.suggestedReply,
        this.cfg.brandName,
        customerSignOff,
        customerFirstName,
      ),
      draftEmail: internalDraftEmail,
    };
  }

  async extractTodosFromEmail(email: {
    sender: string;
    subject: string;
    body: string;
    receivedAt: string;
  }): Promise<EmailTodoItem[]> {
    const parsed = await this.chatJson(
      'Extract actionable todos for a store support manager from incoming emails. Ignore newsletters/spam (return {"todos": []}). Return JSON: {"todos": [{"task": string, "priority": "High"|"Medium"|"Low", "dueDate": string|null, "reference": string, "notes": string}]}',
      JSON.stringify(email),
      EmailTodosOutputSchema,
    );
    return parsed.todos;
  }

  async summarizeDay(
    metrics: DailyMetrics,
    ticketSummaries: string[],
  ): Promise<string> {
    if (!this.cfg.nvidiaApiKey || ticketSummaries.length === 0) {
      return `Processed ${metrics.ticketsAnalyzed} tickets (${metrics.autoDraftedResolved} resolved, ${metrics.warehouseKnocked} warehouse escalations, ${metrics.issuesLogged} Notion issues) and scanned ${metrics.emailsScanned} emails (${metrics.todosCreated} todos).`;
    }
    return this.chatCompletion({
      model: this.cfg.nvidiaModel,
      systemPrompt:
        "Write a concise 3-4 sentence daily support operations summary highlighting key packaging/delivery patterns and workload.",
      userPrompt: JSON.stringify({ metrics, ticketSummaries }),
      maxTokens: 300,
      temperature: 0.2,
    });
  }
}
