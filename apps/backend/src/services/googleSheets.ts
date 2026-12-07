import type { ShopifyOrderSummary, TicketIssueDetails } from "@express-supports/shared";
import { env } from "../config/env.js";
import type { PostgresSupportStore } from "../db/postgres.js";

export type SheetStatus =
  | "Open"
  | "In Progress"
  | "Pending Customer"
  | "Escalated"
  | "Resolved"
  | "Closed";

export interface SheetFollowupRow {
  ticketId: string;
  orderNumber: string | null;
  trackingNumber: string | null;
  issue: string;
  status: SheetStatus;
  followup: string;
  result: string;
}

export function mapTriageToSheetStatus(
  decision: "resolve" | "knock_warehouse" | "needs_review",
): SheetStatus {
  if (decision === "knock_warehouse") return "Escalated";
  if (decision === "needs_review") return "In Progress";
  return "Open";
}

export function extractTrackingString(order: ShopifyOrderSummary | null): string {
  if (!order) return "";
  const nums = (order.tracking ?? [])
    .map((t) => (t.number ? (t.company ? `${t.company}: ${t.number}` : t.number) : ""))
    .filter(Boolean);
  return Array.from(new Set(nums)).join(", ");
}

export function formatIssueCell(
  issue: TicketIssueDetails | null,
  summary: string,
): string {
  if (!issue) return summary.slice(0, 300);
  return `[${issue.priority}] ${issue.category}: ${issue.reason}`.slice(0, 400);
}

export class GoogleSheetsService {
  constructor(private readonly store: PostgresSupportStore) {}

  isConfigured(): boolean {
    return Boolean(
      env.GOOGLE_SHEETS_SPREADSHEET_ID &&
        env.GMAIL_CLIENT_ID &&
        env.GMAIL_CLIENT_SECRET,
    );
  }

  private async getAccessToken(): Promise<string | null> {
    const refreshToken =
      env.GOOGLE_SHEETS_REFRESH_TOKEN ||
      (await this.store.getKvState("google_sheets_refresh_token"));
    if (!refreshToken || !env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
      return null;
    }

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GMAIL_CLIENT_ID,
        client_secret: env.GMAIL_CLIENT_SECRET,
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

    const sheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;
    const tab = env.GOOGLE_SHEETS_TAB || "Sheet1";

    const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${tab}!B8:B1000`)}`;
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
    for (let i = 0; i < existingRows.length; i++) {
      const cell = String(existingRows[i]?.[0] ?? "").replace(/^#/, "").trim();
      if (cell && cell === normalizedTicket) {
        targetRowNum = 8 + i;
        break;
      }
    }

    const values = [
      [
        `#${normalizedTicket}`,
        row.orderNumber || "Unknown",
        row.trackingNumber || "",
        row.issue,
        row.status,
        row.followup,
        row.result,
      ],
    ];

    const writeRow = targetRowNum ?? 8 + existingRows.length;
    const writeUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${tab}!B${writeRow}:H${writeRow}`)}?valueInputOption=USER_ENTERED`;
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
