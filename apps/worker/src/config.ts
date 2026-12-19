import type { IssueCategory, ShopifyOrderSummary } from "@express-supports/shared";

export interface WorkerRuntimeConfig {
  databaseUrl: string;
  apiSecret: string;
  nvidiaApiKey: string;
  nvidiaBaseUrl: string;
  nvidiaModel: string;
  nvidiaVisionModel: string;
  shopifyShopDomain: string;
  shopifyAdminToken: string;
  shopifyClientId: string;
  shopifyClientSecret: string;
  shopifyScopes: string;
  shopifyOauthSessionJson: string;
  shopifyApiVersion: string;
  shopifyStockLocation: string;
  notionToken: string;
  notionIssuesDbId: string;
  notionTodosDbId: string;
  notionDailyRecordsDbId: string;
  notionProductAnalyticsDbId: string;
  notionAnalysisHistoryDbId: string;
  notionReportPageId: string;
  googleSheetsId: string;
  googleSheetsTab: string;
  googleSheetsRefreshToken: string;
  emailProvider: "gmail" | "outlook";
  warehouseEmail: string[];
  warehouseCcEmails: string[];
  emailFrom: string;
  gmailUserEmail: string;
  gmailAppPassword: string;
  gmailClientId: string;
  gmailClientSecret: string;
  gmailRefreshToken: string;
  outlookTenantId: string;
  outlookClientId: string;
  outlookClientSecret: string;
  outlookRefreshToken: string;
  autoSyncCronEnabled: boolean;
  brandName: string;
  agentName: string;
  agentSignOff: string;
  exchangePromoCode: string;
  returnWarehouseAddress: string;
}

function parseEmailList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[;,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function str(bag: Record<string, unknown>, key: string, fallback = ""): string {
  const val = bag[key];
  return typeof val === "string" && val.length > 0 ? val : fallback;
}

export function getWorkerConfig(env: Env): WorkerRuntimeConfig {
  const bag = env as unknown as Record<string, unknown>;
  return {
    databaseUrl: str(bag, "DATABASE_URL"),
    apiSecret: str(bag, "API_SECRET"),
    nvidiaApiKey: str(bag, "NVIDIA_API_KEY"),
    nvidiaBaseUrl: str(bag, "NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"),
    nvidiaModel: str(bag, "NVIDIA_MODEL", "nvidia/nemotron-3-ultra-550b-a55b"),
    nvidiaVisionModel: str(bag, "NVIDIA_VISION_MODEL", "nvidia/nemotron-3.5-super-vl-120b-a12b"),
    shopifyShopDomain: str(bag, "SHOPIFY_SHOP_DOMAIN", "01462a.myshopify.com"),
    shopifyAdminToken: str(bag, "SHOPIFY_ADMIN_TOKEN"),
    shopifyClientId: str(bag, "SHOPIFY_CLIENT_ID"),
    shopifyClientSecret: str(bag, "SHOPIFY_CLIENT_SECRET"),
    shopifyScopes: str(
      bag,
      "SHOPIFY_SCOPES",
      "read_gift_cards,read_locations,write_products,read_products,write_inventory,read_inventory,write_orders,read_orders,write_merchant_managed_fulfillment_orders,read_merchant_managed_fulfillment_orders,read_all_orders",
    ),
    shopifyOauthSessionJson: str(bag, "SHOPIFY_OAUTH_SESSION_JSON"),
    shopifyApiVersion: str(bag, "SHOPIFY_API_VERSION", "2026-10"),
    shopifyStockLocation: str(bag, "SHOPIFY_STOCK_LOCATION", "CLWCA-Ecom"),
    notionToken: str(bag, "NOTION_TOKEN"),
    notionIssuesDbId: str(bag, "NOTION_ISSUES_DB_ID", "427b6b40183381d1a6fdd661b45b0bdc"),
    notionTodosDbId: str(bag, "NOTION_TODOS_DB_ID", "427b6b4018338182b6ace5fa19ca439b"),
    notionDailyRecordsDbId: str(bag, "NOTION_DAILY_RECORDS_DB_ID", "427b6b40183381da9ce7fce73ea6a93f"),
    notionProductAnalyticsDbId: str(bag, "NOTION_PRODUCT_ANALYTICS_DB_ID", "428b6b4018338103ad1bd0090c72e626"),
    notionAnalysisHistoryDbId: str(bag, "NOTION_ANALYSIS_HISTORY_DB_ID", "428b6b40183381de946fd5260d173d8c"),
    notionReportPageId: str(bag, "NOTION_REPORT_PAGE_ID", "428b6b40183381b59bfbd7f2d936d767"),
    googleSheetsId: str(
      bag,
      "GOOGLE_SHEETS_SPREADSHEET_ID",
      "1a9-5g2-1o4PpANe3kI_0DWSOY85yxvE7Gvq9slC5ZLw",
    ),
    googleSheetsTab: str(bag, "GOOGLE_SHEETS_TAB", "Sheet1"),
    googleSheetsRefreshToken: str(bag, "GOOGLE_SHEETS_REFRESH_TOKEN"),
    emailProvider: str(bag, "EMAIL_PROVIDER", "gmail") === "outlook" ? "outlook" : "gmail",
    warehouseEmail: parseEmailList(str(bag, "WAREHOUSE_EMAIL", "jaguirre@clwgroupinc.com,forozco@clwgroupinc.com")),
    warehouseCcEmails: parseEmailList(str(bag, "WAREHOUSE_CC_EMAILS", "mrosenberg@hawkeandco.com,NRosenberg@hawkeandco.com,acruz@hawkeandco.com")),
    emailFrom: str(bag, "EMAIL_FROM", "mrokonu040@gmail.com"),
    gmailUserEmail: str(bag, "GMAIL_USER_EMAIL", "mrokonu040@gmail.com"),
    gmailAppPassword: str(bag, "GMAIL_APP_PASSWORD").replace(/\s+/g, "").trim(),
    gmailClientId: str(bag, "GMAIL_CLIENT_ID"),
    gmailClientSecret: str(bag, "GMAIL_CLIENT_SECRET"),
    gmailRefreshToken: str(bag, "GMAIL_REFRESH_TOKEN"),
    outlookTenantId: str(bag, "OUTLOOK_TENANT_ID", "common"),
    outlookClientId: str(bag, "OUTLOOK_CLIENT_ID"),
    outlookClientSecret: str(bag, "OUTLOOK_CLIENT_SECRET"),
    outlookRefreshToken: str(bag, "OUTLOOK_REFRESH_TOKEN"),
    autoSyncCronEnabled: str(bag, "AUTO_SYNC_CRON_ENABLED", "false") === "true",
    brandName: str(bag, "BRAND_NAME", "Hawke & Co"),
    agentName: str(bag, "AGENT_NAME", "Md. Rokon Uzzaman"),
    agentSignOff: str(bag, "AGENT_SIGN_OFF", "Customer Support Team"),
    exchangePromoCode: str(bag, "EXCHANGE_PROMO_CODE", "NATHAN10"),
    returnWarehouseAddress: str(
      bag,
      "RETURN_WAREHOUSE_ADDRESS",
      "CAPITAL LOGISTICS & WAREHOUSING\nAttn: Hawke & Co.\n3751 Seville Ave\nVernon, CA 90058\nUnited States",
    ).replace(/\\n/g, "\n"),
  };
}

export const WAREHOUSE_CONTACTS = {
  orderStatusPrimary: ["jaguirre@clwgroupinc.com", "forozco@clwgroupinc.com"],
  njWarehouseTo: ["mvalencia@clwgroupinc.com"],
  njWarehouseCc: ["gcorrea@clwgroupinc.com"],
  returnsTo: ["zmedina@clwgroupinc.com"],
  warehouseManager: "nhernandez@clwgroupinc.com",
  ceo: "sunil@clwgroupinc.com",
  mandatoryCc: [
    "mrosenberg@hawkeandco.com",
    "NRosenberg@hawkeandco.com",
    "acruz@hawkeandco.com",
  ],
} as const;

const KNOWN_WAREHOUSE_SET = new Set(
  [
    ...WAREHOUSE_CONTACTS.orderStatusPrimary,
    ...WAREHOUSE_CONTACTS.njWarehouseTo,
    ...WAREHOUSE_CONTACTS.njWarehouseCc,
    ...WAREHOUSE_CONTACTS.returnsTo,
    WAREHOUSE_CONTACTS.warehouseManager,
    WAREHOUSE_CONTACTS.ceo,
  ].map((e) => e.toLowerCase()),
);

function dedupeEmails(emails: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    if (!raw) continue;
    for (const part of raw.split(/[;,]+/)) {
      const cleaned = part.trim();
      if (!cleaned || !cleaned.includes("@")) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

export function resolveWarehouseRouting(
  cfg: WorkerRuntimeConfig,
  input: {
    text?: string;
    issueCategory?: IssueCategory | null;
    order?: ShopifyOrderSummary | null;
    aiTo?: string | null;
    aiCc?: string | null;
  },
): { to: string[]; cc: string[] } {
  const text = input.text ?? "";
  const order = input.order ?? null;

  const isReturns =
    /\b(return\s+(?:status|confirm|confirmation|received|receipt|tracking|package|label|refund|inspection)|returned\s+(?:item|jacket|order|package)|sent\s+(?:it\s+)?back)\b/i.test(
      text,
    );
  const eventLocations = (order?.delivery?.fulfillments ?? [])
    .map((f) => f.latestEvent?.location ?? "")
    .join(" ");
  const isNj =
    !isReturns &&
    /\b(wood\s*ridge|nj\s*warehouse|new\s*jersey|,\s*nj\b|\bnj,\s*us\b)\b/i.test(
      `${eventLocations} ${text}`,
    );
  const isEscalation =
    /\b(escalat(?:e|ed|ion)\s+to\s+(?:manager|ceo|sunil|nhernandez)|warehouse\s+manager|contact\s+sunil)\b/i.test(
      text,
    );

  let defaultTo: string[] = [...WAREHOUSE_CONTACTS.orderStatusPrimary];
  let extraCc: string[] = [];

  if (isReturns) {
    defaultTo = [...WAREHOUSE_CONTACTS.returnsTo];
  } else if (isNj) {
    defaultTo = [...WAREHOUSE_CONTACTS.njWarehouseTo];
    extraCc = [...WAREHOUSE_CONTACTS.njWarehouseCc];
  } else if (isEscalation) {
    defaultTo = [WAREHOUSE_CONTACTS.warehouseManager, WAREHOUSE_CONTACTS.ceo];
  }

  const aiToList = dedupeEmails([input.aiTo]).filter((e) =>
    KNOWN_WAREHOUSE_SET.has(e.toLowerCase()),
  );
  const to = aiToList.length > 0 ? aiToList : defaultTo;

  if (to.some((e) => e.toLowerCase() === "mvalencia@clwgroupinc.com")) {
    extraCc = dedupeEmails([...extraCc, ...WAREHOUSE_CONTACTS.njWarehouseCc]);
  }

  const toLower = new Set(to.map((e) => e.toLowerCase()));
  const cc = dedupeEmails([
    ...extraCc,
    input.aiCc,
    ...WAREHOUSE_CONTACTS.mandatoryCc,
    ...cfg.warehouseCcEmails,
  ]).filter((e) => !toLower.has(e.toLowerCase()));

  return { to, cc };
}

export function buildStorePolicyPrompt(cfg: WorkerRuntimeConfig): string {
  return `Store Brand: ${cfg.brandName} (https://hawkeandco.com | Support: support@hawkeandco.com)
Default Sign-Off: ${cfg.agentSignOff}
Current Date: ${new Date().toISOString().slice(0, 10)}

Official Return, Refund, Exchange & Shipping Policies (https://hawkeandco.com/pages/return-policy):
- Standard Return Window: Full refunds to the original payment method are accepted within **15 days of the delivery date**. Items must be unworn/unused with original packaging and tags attached.
- PAST RETURN WINDOW (> 15 Days Since Delivery — MANDATORY ALTERNATIVE):
  - Never leave a customer with a flat "return window passed" rejection or vague "I can provide details."
  - When a delivery is past the 15-day window (and not damaged/defective), offer a clear, friendly one-time courtesy alternative (provided the item is unworn with original tags and packaging):
    1. **Store Credit** once the item is returned to our warehouse and inspected, OR
    2. **Exchange**: place a new order anytime with the **10% off code ${cfg.exchangePromoCode}**, and send back the original item for **Store Credit** once inspected.
  - Provide the return warehouse address below, note that the customer covers return shipping on non-defective returns (original shipping is non-refundable), and ask them to reply with which option they prefer (or send the return tracking number once shipped).
  - If the order is over 90 days old or an unusual exception, set decision to "needs_review" while still giving a polite, clear response.
- Photo Policy (STRICT): Do NOT ask for photos for normal returns, size exchanges, or delivery inquiries. ONLY ask for photos if the item arrived damaged/defective or is the wrong item / wrong color (if photos are not already attached).
- Approved Return Warehouse Address & Standard Return Instructions (include clearly whenever a customer is returning an item):
    Please send your return to the following address:

    ${cfg.returnWarehouseAddress}

    Return Instructions:
    - Ensure the item is unworn, unused, and has all original tags attached.
    - Include your order number inside and outside the package.
    - Please arrange your own return shipping.
    - Once shipped, share your return tracking number with us.
    - Your refund (or store credit if past 15 days) will be processed following warehouse receipt and inspection. Please allow 5–10 business days for processing.
- Non-Defective Returns (Within 15 Days): Customer covers return shipping unless damaged/incorrect. Original shipping non-refundable.
- Refund Processing: 5–10 business days to original payment method after warehouse receipt and inspection.
- Exchanges (Within 15 Days): Place a new order using 10% discount code ${cfg.exchangePromoCode}; original order is REFUNDED to the original payment method once the return is received and inspected (always include the Return Warehouse Address whenever asking them to ship an item back).
- SIZING, FIT, CHANGED MIND / MOOD CHANGE & MISLABELED GARMENTS (CRITICAL — NO WAREHOUSE KNOCK):
  - Our warehouse ONLY ships, picks, and packs orders. Sizing, fit, color/style preference, or changed mind ("too big", "too small", "doesn't fit", "changed mind") have NOTHING to do with the warehouse — NEVER classify as "knock_warehouse" and NEVER email the warehouse.
  - Sometimes human labeling mistakes happen and a garment gets mislabeled. Even then, do NOT blame or knock the warehouse — get straight to the bottom line in "suggestedReply": ask/confirm **whether the customer wants a Refund or an Exchange** (applying the 15-day rule for Refund vs. Store Credit / ${cfg.exchangePromoCode} Exchange), provide the return warehouse address, and classify as "resolve" with "draftEmail": null.
- Damaged/Defective/Wrong Items (warehouse-packed wrong item/SKU, missing item, physical transit damage, stuck unfulfilled): Report within 5 days of delivery -> classify as "knock_warehouse" (High priority). For sizing/mood change, NEVER classify as "knock_warehouse".
- Free Shipping: Orders $70+.
- Never ask for full credit card numbers. GDPR/CCPA data requests -> "needs_review".

Order Financial Status Playbooks:
- REFUNDED / PARTIALLY_REFUNDED: If "shopifyOrder.financialStatus" is "REFUNDED" (or "PARTIALLY_REFUNDED"):
  - Confirm clearly in "suggestedReply" that the order has already been refunded (or partially refunded) to the original payment method and allow 5–10 business days for the funds to appear on their statement.
  - Do NOT knock the warehouse to ship/check fulfillment on an already REFUNDED order (classify as "resolve" with "draftEmail": null, or "needs_review" only if the customer reports the refund never arrived after 10+ business days or disputes the amount).`;
}

export function buildWarehouseDirectoryPrompt(): string {
  return `Warehouse Email Directory & Routing Rules (USE THESE EXACT EMAILS when audience is "warehouse"):
1. CA / Default Order Status (delivery, unfulfilled, stuck tracking, damaged/wrong/missing item):
   - To: jaguirre@clwgroupinc.com, forozco@clwgroupinc.com
   - PRE-CHECK RULE: Always add a Todo to check with Axiom ERP and Anjelina FIRST before emailing jaguirre/forozco.
2. NJ Warehouse Order Status (whenever tracking/origin is New Jersey / NJ / Wood Ridge, NJ or NJ Warehouse):
   - To: mvalencia@clwgroupinc.com
   - Extra CC: gcorrea@clwgroupinc.com
   - PRE-CHECK RULE: Always add a Todo to check with Axiom ERP and Anjelina FIRST before emailing mvalencia/gcorrea.
3. Return Status & Confirmation (return received, return tracking, refund confirmation after return):
   - To: zmedina@clwgroupinc.com
4. Warehouse Leadership Escalation (only for severe/unresolved escalations):
   - Warehouse Manager: nhernandez@clwgroupinc.com
   - CEO: sunil@clwgroupinc.com
5. MANDATORY CC ON ALL WAREHOUSE EMAILS (NEVER OMIT):
   - Always include: mrosenberg@hawkeandco.com, NRosenberg@hawkeandco.com, acruz@hawkeandco.com (plus gcorrea@clwgroupinc.com for NJ Warehouse).`;
}
