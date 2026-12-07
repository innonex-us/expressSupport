import type { ShopifyOrderSummary, TicketIssueDetails } from "@express-supports/shared";
import type { WorkerRuntimeConfig } from "../config.js";
import type { NeonSupportStore } from "../db/neonStore.js";

// Exact dropdown validation lists from Sheet1!E8:H107 ("Retrurn - Followup")
export const SHEET_ISSUE_OPTIONS = [
  "Damaged Item",
  "Wrong Item Sent",
  "Missing Item",
  "Late Delivery",
  "Quality Issue",
  "Changed Mind",
  "Other",
] as const;
export type SheetIssue = (typeof SHEET_ISSUE_OPTIONS)[number];

export const SHEET_STATUS_OPTIONS = [
  "Open",
  "In Progress",
  "Pending Customer",
  "Escalated",
  "Resolved",
  "Closed",
] as const;
export type SheetStatus = (typeof SHEET_STATUS_OPTIONS)[number];

export const SHEET_FOLLOWUP_OPTIONS = [
  "1st Follow-up",
  "2nd Follow-up",
  "Final Notice",
  "No Follow-up Needed",
  "Completed",
] as const;
export type SheetFollowup = (typeof SHEET_FOLLOWUP_OPTIONS)[number];

export const SHEET_RESULT_OPTIONS = [
  "Full Refund",
  "Partial Refund",
  "Replacement Sent",
  "Store Credit",
  "Rejected",
  "Pending",
] as const;
export type SheetResult = (typeof SHEET_RESULT_OPTIONS)[number];

export const SHEET_PRIORITY_OPTIONS = ["High", "Medium", "Low"] as const;
export type SheetPriority = (typeof SHEET_PRIORITY_OPTIONS)[number];

export interface SheetFollowupRow {
  ticketId: string;
  orderNumber: string | null;
  trackingNumber: string | null;
  issue: SheetIssue;
  status: SheetStatus;
  followup: SheetFollowup;
  result: SheetResult;
  priority: SheetPriority | null;
  orderDate: string | null;
  deliveryDate: string | null;
  /** When true, automatically steps 1st Follow-up -> 2nd Follow-up -> Final Notice on repeated follow-ups */
  advanceFollowup?: boolean;
}

function isOneOf<T extends readonly string[]>(list: T, val: string): val is T[number] {
  return (list as readonly string[]).includes(val);
}

export function mapTriageToSheetStatus(
  decision: "resolve" | "knock_warehouse" | "needs_review",
  order?: ShopifyOrderSummary | null,
): SheetStatus {
  if (decision === "knock_warehouse") return "Escalated";
  if (decision === "needs_review") return "In Progress";
  const fin = (order?.financialStatus || "").toUpperCase();
  if (fin === "REFUNDED") return "Resolved";
  return "Open";
}

export function mapTriageToSheetFollowup(
  decision: "resolve" | "knock_warehouse" | "needs_review",
  order?: ShopifyOrderSummary | null,
): SheetFollowup {
  if (decision === "knock_warehouse" || decision === "needs_review") {
    return "1st Follow-up";
  }
  const fin = (order?.financialStatus || "").toUpperCase();
  if (fin === "REFUNDED") return "Completed";
  return "No Follow-up Needed";
}

export function mapIssueToSheetDropdown(
  issue: TicketIssueDetails | null,
  contextText = "",
): SheetIssue {
  const lower = `${issue?.reason ?? ""} ${contextText}`.toLowerCase();

  if (issue?.category === "Wrong Item") return "Wrong Item Sent";
  if (issue?.category === "Missing Item") return "Missing Item";
  if (issue?.category === "Delivery") return "Late Delivery";
  if (issue?.category === "Damaged") {
    if (
      /\b(quality|stitch|seam|zipper|material|craftsmanship)\b/.test(lower) &&
      !/\b(transit|box|shipping|crushed|ripped|torn|hole|broken)\b/.test(lower)
    ) {
      return "Quality Issue";
    }
    return "Damaged Item";
  }
  if (issue?.category === "Packaging") {
    return /\b(damag|crushed|ripped|torn|broken)\b/.test(lower)
      ? "Damaged Item"
      : "Quality Issue";
  }

  if (/\b(wrong item|wrong color|wrong colour|wrong size|sent wrong|incorrect item)\b/.test(lower)) {
    return "Wrong Item Sent";
  }
  if (/\b(missing item|missing jacket|short ship|not in the box|only received 1)\b/.test(lower)) {
    return "Missing Item";
  }
  if (/\b(damaged|broken|ripped|torn|stain|stained|hole)\b/.test(lower)) {
    return "Damaged Item";
  }
  if (/\b(quality|defect|defective|faulty|zipper|stitching|seam)\b/.test(lower)) {
    return "Quality Issue";
  }
  if (
    /\b(late|delay|delayed|stuck|unfulfilled|not shipped|where is my order|never arrived|tracking|transit|lost package|not received)\b/.test(
      lower,
    )
  ) {
    return "Late Delivery";
  }
  if (
    /\b(changed mind|change my mind|didn't fit|does not fit|doesn't fit|too small|too big|too large|too tight|don't like|want to return|exchange size|size exchange)\b/.test(
      lower,
    )
  ) {
    return "Changed Mind";
  }

  return "Other";
}

export function mapResultToSheetDropdown(
  order: ShopifyOrderSummary | null,
  contextText = "",
): SheetResult {
  const fin = (order?.financialStatus || "").toUpperCase();
  if (fin === "REFUNDED") return "Full Refund";
  if (fin === "PARTIALLY_REFUNDED") return "Partial Refund";

  const lower = contextText.toLowerCase();
  if (/\b(full refund|refunded in full|issued a full refund)\b/.test(lower)) {
    return "Full Refund";
  }
  if (/\b(partial refund|partially refunded)\b/.test(lower)) {
    return "Partial Refund";
  }
  if (/\b(replacement sent|replacement shipped|reshipped|sent a replacement)\b/.test(lower)) {
    return "Replacement Sent";
  }
  if (/\b(store credit|gift card issued)\b/.test(lower)) {
    return "Store Credit";
  }
  if (/\b(claim rejected|return rejected|ineligible|denied)\b/.test(lower)) {
    return "Rejected";
  }
  return "Pending";
}

export function mapPriorityToSheetDropdown(
  issue: TicketIssueDetails | null,
  decision?: "resolve" | "knock_warehouse" | "needs_review",
): SheetPriority {
  if (issue?.priority && isOneOf(SHEET_PRIORITY_OPTIONS, issue.priority)) {
    return issue.priority;
  }
  if (decision === "knock_warehouse") return "High";
  if (decision === "needs_review") return "Medium";
  return "Low";
}

function formatIsoDateOnly(iso: string | null | undefined): string {
  if (!iso) return "";
  const trimmed = iso.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

export function extractOrderDateString(order: ShopifyOrderSummary | null): string {
  return formatIsoDateOnly(order?.createdAt);
}

export function extractDeliveryDateString(order: ShopifyOrderSummary | null): string {
  const fulfillments = order?.delivery?.fulfillments ?? [];
  for (const f of fulfillments) {
    if (f.deliveredAt) {
      const formatted = formatIsoDateOnly(f.deliveredAt);
      if (formatted) return formatted;
    }
  }
  return "";
}

export function extractTrackingString(order: ShopifyOrderSummary | null): string {
  if (!order) return "";
  const nums = (order.tracking ?? [])
    .map((t) => (t.number ? (t.company ? `${t.company}: ${t.number}` : t.number) : ""))
    .filter(Boolean);
  return Array.from(new Set(nums)).join(", ");
}

function resolveNextFollowup(
  requested: SheetFollowup,
  existingRaw: string,
  advanceFollowup: boolean,
): SheetFollowup {
  if (requested === "Completed" || requested === "No Follow-up Needed") {
    return requested;
  }
  if (advanceFollowup) {
    if (existingRaw === "1st Follow-up") return "2nd Follow-up";
    if (existingRaw === "2nd Follow-up") return "Final Notice";
    if (existingRaw === "Final Notice") return "Final Notice";
  }
  return isOneOf(SHEET_FOLLOWUP_OPTIONS, requested) ? requested : "1st Follow-up";
}

export class WorkerGoogleSheetsService {
  constructor(
    private readonly cfg: WorkerRuntimeConfig,
    private readonly store: NeonSupportStore,
  ) {}

  isConfigured(): boolean {
    return Boolean(
      this.cfg.googleSheetsId &&
        this.cfg.gmailClientId &&
        this.cfg.gmailClientSecret,
    );
  }

  private async getAccessToken(): Promise<string | null> {
    const refreshToken =
      this.cfg.googleSheetsRefreshToken ||
      (await this.store.getKvState("google_sheets_refresh_token")) ||
      this.cfg.gmailRefreshToken;
    if (!refreshToken || !this.cfg.gmailClientId || !this.cfg.gmailClientSecret) {
      return null;
    }

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.cfg.gmailClientId,
        client_secret: this.cfg.gmailClientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { access_token?: string };
    return json.access_token ?? null;
  }

  async upsertFollowupRow(row: SheetFollowupRow): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const token = await this.getAccessToken();
    if (!token) return false;

    const sheetId = this.cfg.googleSheetsId;
    const tab = this.cfg.googleSheetsTab || "Sheet1";

    // Read existing table (B8:K107 — matches Sheet1 dashboard formula range)
    const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${tab}!B8:K107`)}`;
    const readRes = await fetch(readUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!readRes.ok) {
      throw new Error(`Google Sheets read failed (${readRes.status}): ${await readRes.text()}`);
    }
    const readData = (await readRes.json()) as { values?: string[][] };
    const existingRows = readData.values ?? [];

    const normalizedTicket = row.ticketId.replace(/^#/, "").trim();
    let targetRowNum: number | null = null;
    let existingRow: string[] = [];
    let firstEmptyRowNum: number | null = null;

    for (let i = 0; i < existingRows.length; i++) {
      const cells = existingRows[i] ?? [];
      const rowHasAny = cells.some((c) => String(c ?? "").trim() !== "");
      if (!rowHasAny && firstEmptyRowNum === null) {
        firstEmptyRowNum = 8 + i;
      }
      const cell = String(cells[0] ?? "").replace(/^#/, "").trim();
      if (cell && cell === normalizedTicket) {
        targetRowNum = 8 + i;
        existingRow = cells;
        break;
      }
    }

    const preservedOrder = existingRow[1]?.trim() || "";
    const preservedTracking = existingRow[2]?.trim() || "";
    const existingIssue = existingRow[3]?.trim() || "";
    const existingFollowup = existingRow[5]?.trim() || "";
    const existingResult = existingRow[6]?.trim() || "";
    const existingPriority = existingRow[7]?.trim() || "";
    const preservedOrderDate = existingRow[8]?.trim() || "";
    const preservedDeliveryDate = existingRow[9]?.trim() || "";

    // Strictly enforce Sheet1 dropdown validation lists on E, F, G, H, I
    const safeIssue: SheetIssue = isOneOf(SHEET_ISSUE_OPTIONS, row.issue)
      ? row.issue
      : isOneOf(SHEET_ISSUE_OPTIONS, existingIssue)
        ? existingIssue
        : "Other";

    const safeStatus: SheetStatus = isOneOf(SHEET_STATUS_OPTIONS, row.status)
      ? row.status
      : "Open";

    const safeFollowup: SheetFollowup = resolveNextFollowup(
      row.followup,
      existingFollowup,
      Boolean(row.advanceFollowup && targetRowNum !== null),
    );

    const safeResult: SheetResult =
      row.result !== "Pending" && isOneOf(SHEET_RESULT_OPTIONS, row.result)
        ? row.result
        : existingResult &&
            existingResult !== "Pending" &&
            isOneOf(SHEET_RESULT_OPTIONS, existingResult)
          ? existingResult
          : isOneOf(SHEET_RESULT_OPTIONS, row.result)
            ? row.result
            : "Pending";

    const safePriority: SheetPriority =
      row.priority && isOneOf(SHEET_PRIORITY_OPTIONS, row.priority)
        ? row.priority
        : isOneOf(SHEET_PRIORITY_OPTIONS, existingPriority)
          ? existingPriority
          : "Medium";

    const values = [
      [
        `#${normalizedTicket}`,
        row.orderNumber?.trim() || preservedOrder || "",
        row.trackingNumber?.trim() || preservedTracking || "",
        safeIssue,
        safeStatus,
        safeFollowup,
        safeResult,
        safePriority,
        formatIsoDateOnly(row.orderDate) || preservedOrderDate || "",
        formatIsoDateOnly(row.deliveryDate) || preservedDeliveryDate || "",
      ],
    ];

    const writeRowNum =
      targetRowNum !== null
        ? targetRowNum
        : firstEmptyRowNum !== null
          ? firstEmptyRowNum
          : 8 + existingRows.length;

    const writeUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${tab}!B${writeRowNum}:K${writeRowNum}`)}?valueInputOption=USER_ENTERED`;
    const res = await fetch(writeUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ values }),
    });
    if (!res.ok) {
      throw new Error(`Google Sheets write failed (${res.status}): ${await res.text()}`);
    }
    return true;
  }
}
