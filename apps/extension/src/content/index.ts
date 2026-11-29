import type {
  ExecuteTicketAction,
  ExecuteTicketActionResponse,
  TicketAnalysisResult,
} from "@express-supports/shared";
import {
  extractZendeskTicket,
  getTicketIdFromUrl,
  insertReplyIntoZendesk,
} from "./zendeskDom.js";

const ROOT_ID = "express-supports-assistant-root";

function sendBg<T>(message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!res?.ok) {
        reject(new Error(res?.error || "Request failed"));
        return;
      }
      resolve(res.data as T);
    });
  });
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

class ZendeskAssistantPanel {
  private host: HTMLElement;
  private shadow: ShadowRoot;
  private collapsed = false;
  private loading = false;
  private currentTicketId: string | null = null;
  private analysis: TicketAnalysisResult | null = null;
  private statusMsg = "";
  private errorMsg = "";

  constructor() {
    this.host = document.createElement("div");
    this.host.id = ROOT_ID;
    this.shadow = this.host.attachShadow({ mode: "open" });
    document.body.appendChild(this.host);
    this.render();
  }

  setTicketId(ticketId: string | null) {
    if (this.currentTicketId !== ticketId) {
      this.currentTicketId = ticketId;
      this.analysis = null;
      this.statusMsg = "";
      this.errorMsg = "";
      this.render();
    }
  }

  private async handleAnalyze() {
    const payload = extractZendeskTicket();
    if (!payload) {
      this.errorMsg = "Open a Zendesk ticket page (/agent/tickets/123) first.";
      this.render();
      return;
    }

    this.loading = true;
    this.errorMsg = "";
    this.statusMsg = "Checking Shopify order & running NVIDIA AI triage...";
    this.render();

    try {
      this.analysis = await sendBg<TicketAnalysisResult>({
        type: "ANALYZE_TICKET",
        payload,
      });
      this.statusMsg = "Analysis ready. Review draft before inserting.";
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
      this.statusMsg = "";
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleExecute(
    action: ExecuteTicketAction["action"],
  ) {
    if (!this.analysis) return;

    this.loading = true;
    this.errorMsg = "";
    this.statusMsg = "Running action...";
    this.render();

    const payload: ExecuteTicketAction = {
      ticketId: this.analysis.ticketId,
      action,
      orderNumber: this.analysis.extractedOrderNumber,
      customerEmail: this.analysis.extractedCustomerEmail,
      issue: this.analysis.issue ?? undefined,
      warehouseNotes: this.analysis.summary,
    };

    try {
      const res = await sendBg<ExecuteTicketActionResponse>({
        type: "EXECUTE_ACTION",
        payload,
      });
      this.statusMsg = res.notionIssueUrl
        ? `${res.message}`
        : res.message;
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private handleInsertDraft() {
    const textarea = this.shadow.querySelector<HTMLTextAreaElement>("#es-reply-box");
    const draft = textarea?.value ?? this.analysis?.suggestedReply ?? "";
    if (!draft) return;

    const inserted = insertReplyIntoZendesk(draft);
    if (inserted) {
      this.statusMsg = "Draft inserted into Zendesk composer. Review and hit Submit.";
      this.errorMsg = "";
    } else {
      navigator.clipboard?.writeText(draft).catch(() => undefined);
      this.errorMsg =
        "Could not locate Zendesk reply box automatically — copied draft to clipboard!";
    }
    this.render();
  }

  private render() {
    if (!this.currentTicketId) {
      this.host.style.display = "none";
      return;
    }
    this.host.style.display = "block";

    const decisionBadgeColor =
      this.analysis?.decision === "resolve"
        ? "#16a34a"
        : this.analysis?.decision === "knock_warehouse"
          ? "#dc2626"
          : "#d97706";

    const decisionLabel =
      this.analysis?.decision === "resolve"
        ? "Resolvable"
        : this.analysis?.decision === "knock_warehouse"
          ? "Knock Warehouse"
          : "Needs Review";

    const order = this.analysis?.order;

    this.shadow.innerHTML = `
      <style>
        :host {
          position: fixed;
          right: 18px;
          bottom: 18px;
          z-index: 999999;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .card {
          width: ${this.collapsed ? "240px" : "390px"};
          max-height: 82vh;
          overflow-y: auto;
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #334155;
          border-radius: 12px;
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
          font-size: 13px;
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 14px;
          background: #1e293b;
          border-bottom: 1px solid #334155;
          border-radius: 12px 12px 0 0;
        }
        .title { font-weight: 700; font-size: 13px; }
        .ticket-pill {
          background: #334155;
          color: #cbd5e1;
          padding: 2px 7px;
          border-radius: 999px;
          font-size: 11px;
          margin-left: 6px;
        }
        .icon-btn {
          background: transparent;
          color: #cbd5e1;
          border: none;
          cursor: pointer;
          font-size: 14px;
          padding: 2px 6px;
        }
        .body { padding: 12px 14px; display: ${this.collapsed ? "none" : "flex"}; flex-direction: column; gap: 10px; }
        .btn {
          border: none;
          border-radius: 8px;
          padding: 8px 10px;
          font-weight: 600;
          font-size: 12px;
          cursor: pointer;
          transition: opacity 0.15s ease;
        }
        .btn:disabled { opacity: 0.55; cursor: not-allowed; }
        .btn-primary { background: #3b82f6; color: white; width: 100%; }
        .btn-success { background: #16a34a; color: white; flex: 1; }
        .btn-danger { background: #dc2626; color: white; flex: 1; }
        .btn-secondary { background: #334155; color: #f8fafc; flex: 1; }
        .row { display: flex; gap: 8px; }
        .box {
          background: #1e293b;
          border: 1px solid #334155;
          border-radius: 8px;
          padding: 9px 10px;
        }
        .label { font-size: 11px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 4px; }
        .badge {
          display: inline-block;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 700;
          color: white;
          background: ${decisionBadgeColor};
        }
        textarea {
          width: 100%;
          box-sizing: border-box;
          min-height: 110px;
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #475569;
          border-radius: 6px;
          padding: 8px;
          font-family: inherit;
          font-size: 12px;
          resize: vertical;
        }
        a { color: #60a5fa; text-decoration: none; }
        .status { color: #86efac; font-size: 12px; }
        .error { color: #fca5a5; font-size: 12px; }
      </style>
      <div class="card">
        <div class="header">
          <div>
            <span class="title">ExpressSupports AI</span>
            <span class="ticket-pill">#${escapeHtml(this.currentTicketId)}</span>
          </div>
          <button class="icon-btn" id="es-toggle" title="Collapse/Expand">
            ${this.collapsed ? "▲" : "▼"}
          </button>
        </div>
        <div class="body">
          <button class="btn btn-primary" id="es-analyze" ${this.loading ? "disabled" : ""}>
            ${this.loading ? "Working..." : this.analysis ? "Re-Analyze Ticket" : "Analyze Ticket & Check Shopify"}
          </button>

          ${this.statusMsg ? `<div class="status">${escapeHtml(this.statusMsg)}</div>` : ""}
          ${this.errorMsg ? `<div class="error">${escapeHtml(this.errorMsg)}</div>` : ""}

          ${
            this.analysis
              ? `
            <div class="box">
              <div class="label">AI Triage</div>
              <span class="badge">${decisionLabel}</span>
              <div style="margin-top:6px; line-height:1.4;">${escapeHtml(this.analysis.summary)}</div>
            </div>

            <div class="box">
              <div class="label">Shopify Order</div>
              ${
                order
                  ? `
                <div><strong>${escapeHtml(order.name)}</strong> • ${escapeHtml(order.fulfillmentStatus || "UNFULFILLED")} / ${escapeHtml(order.financialStatus || "UNKNOWN")}</div>
                <div style="color:#cbd5e1; margin-top:3px;">${escapeHtml(order.customerName || "")} (${escapeHtml(order.email || "No email")})</div>
                <div style="color:#94a3b8; margin-top:3px;">Items: ${order.lineItems.map((i) => `${i.quantity}x ${escapeHtml(i.title)}`).join(", ")}</div>
                ${
                  order.tracking.length
                    ? `<div style="margin-top:4px;">Tracking: ${order.tracking.map((t) => (t.url ? `<a href="${escapeHtml(t.url)}" target="_blank">${escapeHtml(t.number || "Track")}</a>` : escapeHtml(t.number || ""))).join(", ")}</div>`
                    : `<div style="color:#fbbf24; margin-top:4px;">No tracking info yet</div>`
                }
                ${order.adminUrl ? `<div style="margin-top:4px;"><a href="${escapeHtml(order.adminUrl)}" target="_blank">Open in Shopify Admin ↗</a></div>` : ""}
              `
                  : `<div style="color:#fbbf24;">No matching Shopify order found (Order hint: ${escapeHtml(this.analysis.extractedOrderNumber || "none")}, Email: ${escapeHtml(this.analysis.extractedCustomerEmail || "none")})</div>`
              }
            </div>

            ${
              this.analysis.issue
                ? `
              <div class="box">
                <div class="label">Detected Issue (${escapeHtml(this.analysis.issue.priority)} Priority)</div>
                <div><strong>${escapeHtml(this.analysis.issue.category)}:</strong> ${escapeHtml(this.analysis.issue.reason)}</div>
              </div>
            `
                : ""
            }

            <div class="box">
              <div class="label">Draft Reply (Assist Mode)</div>
              <textarea id="es-reply-box">${escapeHtml(this.analysis.suggestedReply)}</textarea>
              <div class="row" style="margin-top:8px;">
                <button class="btn btn-secondary" id="es-insert">Insert Draft</button>
                <button class="btn btn-success" id="es-resolved" ${this.loading ? "disabled" : ""}>Mark Resolved</button>
              </div>
              <div class="row" style="margin-top:6px;">
                <button class="btn btn-danger" id="es-warehouse" ${this.loading ? "disabled" : ""}>
                  Knock Warehouse & Log to Notion
                </button>
              </div>
            </div>
          `
              : ""
          }
        </div>
      </div>
    `;

    this.shadow.getElementById("es-toggle")?.addEventListener("click", () => {
      this.collapsed = !this.collapsed;
      this.render();
    });
    this.shadow
      .getElementById("es-analyze")
      ?.addEventListener("click", () => void this.handleAnalyze());
    this.shadow
      .getElementById("es-insert")
      ?.addEventListener("click", () => this.handleInsertDraft());
    this.shadow
      .getElementById("es-resolved")
      ?.addEventListener("click", () => void this.handleExecute("mark_resolved"));
    this.shadow
      .getElementById("es-warehouse")
      ?.addEventListener("click", () => void this.handleExecute("knock_warehouse"));
  }
}

if (!document.getElementById(ROOT_ID)) {
  const panel = new ZendeskAssistantPanel();
  const syncUrl = () => panel.setTicketId(getTicketIdFromUrl());
  syncUrl();
  setInterval(syncUrl, 1000);
}
