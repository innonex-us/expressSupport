import type { IssueCategory, ShopifyOrderSummary } from "@express-supports/shared";
import { env } from "./env.js";

export const WAREHOUSE_CONTACTS = {
  // CA / Default Order Status (check Axiom ERP & Anjelina first)
  orderStatusPrimary: [
    "jaguirre@clwgroupinc.com",
    "forozco@clwgroupinc.com",
  ],
  // NJ Warehouse Order Status (check Axiom ERP & Anjelina first)
  njWarehouseTo: ["mvalencia@clwgroupinc.com"],
  njWarehouseCc: ["gcorrea@clwgroupinc.com"],
  // Return status & confirmation
  returnsTo: ["zmedina@clwgroupinc.com"],
  // Escalation leadership
  warehouseManager: "nhernandez@clwgroupinc.com",
  ceo: "sunil@clwgroupinc.com",
  // Mandatory CC on ALL warehouse emails
  mandatoryCc: [
    "mrosenberg@hawkeandco.com",
    "NRosenberg@hawkeandco.com",
    "acruz@hawkeandco.com",
  ],
} as const;

export interface WarehouseRoute {
  route: "returns" | "nj_warehouse" | "ca_warehouse" | "escalation";
  to: string[];
  cc: string[];
  requiresAxiomAndAnjelinaPrecheck: boolean;
}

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

function isReturnStatusContext(text: string): boolean {
  return /\b(return\s+(?:status|confirm|confirmation|received|receipt|tracking|package|label|refund|inspection)|returned\s+(?:item|jacket|order|package)|sent\s+(?:it\s+)?back)\b/i.test(
    text,
  );
}

function isNjWarehouseContext(
  text: string,
  order: ShopifyOrderSummary | null,
): boolean {
  const eventLocations = (order?.delivery?.fulfillments ?? [])
    .map((f) => f.latestEvent?.location ?? "")
    .join(" ");
  const combined = `${eventLocations} ${text}`;
  return /\b(wood\s*ridge|nj\s*warehouse|new\s*jersey|,\s*nj\b|\bnj,\s*us\b)\b/i.test(
    combined,
  );
}

function isManagementEscalationContext(text: string): boolean {
  return /\b(escalat(?:e|ed|ion)\s+to\s+(?:manager|ceo|sunil|nhernandez)|warehouse\s+manager|contact\s+sunil)\b/i.test(
    text,
  );
}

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

/**
 * Resolves exact To / CC recipients for any warehouse email.
 * Always enforces mandatory CCs (mrosenberg, NRosenberg, acruz + env WAREHOUSE_CC_EMAILS).
 */
export function resolveWarehouseRouting(input: {
  text?: string;
  issueCategory?: IssueCategory | null;
  order?: ShopifyOrderSummary | null;
  aiTo?: string | null;
  aiCc?: string | null;
}): WarehouseRoute {
  const text = input.text ?? "";
  const order = input.order ?? null;

  const isReturns = isReturnStatusContext(text);
  const isNj = !isReturns && isNjWarehouseContext(text, order);
  const isEscalation = isManagementEscalationContext(text);

  let route: WarehouseRoute["route"] = "ca_warehouse";
  let defaultTo: string[] = [...WAREHOUSE_CONTACTS.orderStatusPrimary];
  let extraCc: string[] = [];
  let requiresAxiomAndAnjelinaPrecheck = true;

  if (isReturns) {
    route = "returns";
    defaultTo = [...WAREHOUSE_CONTACTS.returnsTo];
    requiresAxiomAndAnjelinaPrecheck = false;
  } else if (isNj) {
    route = "nj_warehouse";
    defaultTo = [...WAREHOUSE_CONTACTS.njWarehouseTo];
    extraCc = [...WAREHOUSE_CONTACTS.njWarehouseCc];
    requiresAxiomAndAnjelinaPrecheck = true;
  } else if (isEscalation) {
    route = "escalation";
    defaultTo = [WAREHOUSE_CONTACTS.warehouseManager, WAREHOUSE_CONTACTS.ceo];
    requiresAxiomAndAnjelinaPrecheck = false;
  }

  // Keep AI-selected 'to' only if it picked valid known warehouse contacts; otherwise use deterministic route
  const aiToList = dedupeEmails([input.aiTo]).filter((e) =>
    KNOWN_WAREHOUSE_SET.has(e.toLowerCase()),
  );
  const to = aiToList.length > 0 ? aiToList : defaultTo;

  // If NJ contact mvalencia is in To, always ensure gcorrea is in CC
  if (to.some((e) => e.toLowerCase() === "mvalencia@clwgroupinc.com")) {
    extraCc = dedupeEmails([...extraCc, ...WAREHOUSE_CONTACTS.njWarehouseCc]);
  }

  const toLowerSet = new Set(to.map((e) => e.toLowerCase()));
  const cc = dedupeEmails([
    ...extraCc,
    input.aiCc,
    ...WAREHOUSE_CONTACTS.mandatoryCc,
    ...env.WAREHOUSE_CC_EMAILS,
  ]).filter((e) => !toLowerSet.has(e.toLowerCase()));

  return {
    route,
    to,
    cc,
    requiresAxiomAndAnjelinaPrecheck,
  };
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
