import type {
  AnalyzeStepId,
  AnalyzeStreamEvent,
  DailyMetrics,
  ExecuteTicketAction,
  ExecuteTicketActionResponse,
  TicketAnalysisResult,
  ZendeskTicketPayload,
} from "@express-supports/shared";
import { ICONS } from "./icons.js";

interface LiveStep {
  id: AnalyzeStepId;
  label: string;
  status: "pending" | "running" | "done" | "error";
  detail: string;
  elapsedMs?: number;
}

interface TabSessionState {
  tabId: number;
  url: string | null;
  ticketId: string | null;
  ticket: ZendeskTicketPayload | null;
  analysis: TicketAnalysisResult | null;
  liveSteps: LiveStep[];
  liveProgressCollapsed: boolean;
  banner: { kind: "info" | "success" | "error"; text: string } | null;
}

const SESSION_STORAGE_KEY = "es_tab_states_v1";

interface HealthResponse {
  ok: boolean;
  emailProvider: string;
  emailConfigured: boolean;
  notionConfigured: boolean;
  nvidiaConfigured: boolean;
  shopifyConfigured: boolean;
}

type ActiveTabView = "ticket" | "ops" | "settings";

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

class SidebarController {
  private root = document.getElementById("app")!;
  private activeView: ActiveTabView = "ticket";
  private loading = false;
  private health: HealthResponse | null = null;
  private healthError = "";
  private metrics: DailyMetrics | null = null;
  private activeTabId: number | null = null;
  private activeTabUrl: string | null = null;
  private activeTicketId: string | null = null;
  private activeTicket: ZendeskTicketPayload | null = null;
  private analysis: TicketAnalysisResult | null = null;
  private liveSteps: LiveStep[] = [];
  private liveProgressCollapsed = false;
  private banner: { kind: "info" | "success" | "error"; text: string } | null = null;
  private tabStates = new Map<number, TabSessionState>();
  private backendUrl = "http://127.0.0.1:4000";
  private apiSecret = "";
  private defaultZendeskCc = "mrosenberg@hawkeandco.com";
  private includeCc = true;

  async init() {
    const stored = await chrome.storage.sync.get({
      backendUrl: "http://127.0.0.1:4000",
      apiSecret: "",
      defaultZendeskCc: "mrosenberg@hawkeandco.com",
    });
    this.backendUrl = String(stored.backendUrl || "http://127.0.0.1:4000");
    this.apiSecret = String(stored.apiSecret || "");
    this.defaultZendeskCc = String(
      stored.defaultZendeskCc ?? "mrosenberg@hawkeandco.com",
    );

    try {
      const sessionData = await chrome.storage.session.get(SESSION_STORAGE_KEY);
      const raw = sessionData?.[SESSION_STORAGE_KEY] as
        | Record<string, TabSessionState>
        | undefined;
      if (raw && typeof raw === "object") {
        for (const [k, v] of Object.entries(raw)) {
          const numId = Number(k);
          if (!Number.isNaN(numId) && v) {
            this.tabStates.set(numId, v);
          }
        }
      }
    } catch {
      // session storage unavailable
    }

    chrome.tabs.onActivated.addListener(() => void this.refreshActiveTicket());
    chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
      if (changeInfo.url || changeInfo.status === "complete") {
        void this.refreshActiveTicket();
      }
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.tabStates.delete(tabId);
      void this.persistTabStates();
    });
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "TICKET_URL_CHANGED") {
        void this.refreshActiveTicket();
      }
    });

    await Promise.all([this.refreshHealthAndMetrics(), this.refreshActiveTicket()]);
  }

  private async persistTabStates() {
    if (this.activeTabId !== null && this.activeTicketId) {
      this.tabStates.set(this.activeTabId, {
        tabId: this.activeTabId,
        url: this.activeTabUrl,
        ticketId: this.activeTicketId,
        ticket: this.activeTicket,
        analysis: this.analysis,
        liveSteps: this.liveSteps,
        liveProgressCollapsed: this.liveProgressCollapsed,
        banner: this.banner,
      });
    }
    try {
      const serialized: Record<string, TabSessionState> = {};
      for (const [k, v] of this.tabStates.entries()) {
        serialized[String(k)] = v;
      }
      await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: serialized });
    } catch {
      // ignore storage quota / availability errors
    }
  }

  private async refreshHealthAndMetrics() {
    try {
      this.health = await sendBg<HealthResponse>({ type: "HEALTH_CHECK" });
      this.healthError = "";
      this.metrics = await sendBg<DailyMetrics>({ type: "GET_TODAY_METRICS" });
    } catch (err) {
      this.health = null;
      this.healthError = err instanceof Error ? err.message : String(err);
    }
    this.render();
  }

  private async refreshActiveTicket() {
    try {
      const data = await sendBg<{
        tabId: number | null;
        url: string | null;
        isZendesk: boolean;
        ticketId: string | null;
        ticket: ZendeskTicketPayload | null;
      }>({ type: "GET_ACTIVE_TICKET" });

      // Keep the current Zendesk response visible when switching to non-Zendesk tabs (Shopify, Gmail, etc.)
      if (!data.isZendesk) {
        this.render();
        return;
      }

      // Persist the previous Zendesk tab's state before switching
      if (this.activeTabId !== null && this.activeTabId !== data.tabId && this.activeTicketId) {
        void this.persistTabStates();
      }

      this.activeTabId = data.tabId;
      this.activeTabUrl = data.url;

      const savedForTab = data.tabId !== null ? this.tabStates.get(data.tabId) : undefined;
      if (savedForTab && savedForTab.ticketId === data.ticketId && data.ticketId !== null) {
        // Same Zendesk tab & same ticket URL: restore/keep response intact
        this.activeTicketId = savedForTab.ticketId;
        this.activeTicket = data.ticket ?? savedForTab.ticket;
        this.analysis = savedForTab.analysis;
        this.liveSteps = savedForTab.liveSteps;
        this.liveProgressCollapsed = savedForTab.liveProgressCollapsed;
        this.banner = savedForTab.banner;
      } else if (data.ticketId !== this.activeTicketId || data.tabId !== this.activeTabId) {
        // Ticket URL actually changed (or switched to another Zendesk ticket tab without saved state)
        this.activeTicketId = data.ticketId;
        this.activeTicket = data.ticket;
        this.analysis = null;
        this.liveSteps = [];
        this.liveProgressCollapsed = false;
        this.banner = null;
      } else {
        this.activeTicketId = data.ticketId;
        this.activeTicket = data.ticket;
      }
    } catch {
      // Do not erase existing analysis on transient tab/content-script read errors
    }
    this.render();
  }

  private setLiveStep(
    id: AnalyzeStepId,
    patch: Partial<Omit<LiveStep, "id" | "label">>,
  ) {
    const step = this.liveSteps.find((s) => s.id === id);
    if (!step) return;
    Object.assign(step, patch);
    this.render();
  }

  private async handleAnalyze() {
    this.loading = true;
    this.analysis = null;
    this.banner = null;
    this.liveProgressCollapsed = false;
    this.liveSteps = [
      {
        id: "read_zendesk",
        label: "1. Read Zendesk Ticket",
        status: "running",
        detail: "Extracting ticket thread, customer email, and fields from active tab...",
      },
      {
        id: "extract_hints",
        label: "2. Extract Order & Email Hints",
        status: "pending",
        detail: "Waiting...",
      },
      {
        id: "query_shopify",
        label: "3. Check Shopify Order",
        status: "pending",
        detail: "Waiting...",
      },
      {
        id: "ai_triage",
        label: "4. Run AI Triage & Draft Reply",
        status: "pending",
        detail: "Waiting...",
      },
      {
        id: "sync_notion",
        label: "5. Save Tracker & Product Analytics",
        status: "pending",
        detail: "Waiting...",
      },
    ];
    this.render();

    try {
      const tRead = Date.now();
      const data = await sendBg<{
        ticketId: string | null;
        ticket: ZendeskTicketPayload | null;
      }>({ type: "GET_ACTIVE_TICKET" });

      if (!data.ticket) {
        this.setLiveStep("read_zendesk", {
          status: "error",
          detail: "No active Zendesk ticket found on current tab.",
        });
        throw new Error("Open a Zendesk ticket (/agent/tickets/...) in the active tab first.");
      }

      this.activeTicketId = data.ticketId;
      this.activeTicket = data.ticket;
      const imgCount = data.ticket.images?.length ?? 0;
      this.setLiveStep("read_zendesk", {
        status: "done",
        detail: `Ticket #${data.ticket.ticketId} • ${data.ticket.messages.length} msg(s) • ${imgCount} image(s) • ${data.ticket.customerEmail || "no email"}`,
        elapsedMs: Date.now() - tRead,
      });

      const result = await new Promise<TicketAnalysisResult>((resolve, reject) => {
        const port = chrome.runtime.connect({ name: "analyze-stream" });
        let settled = false;

        port.onMessage.addListener((event: AnalyzeStreamEvent) => {
          if (event.type === "progress") {
            if (
              event.step === "extract_hints" ||
              event.step === "query_shopify" ||
              event.step === "ai_triage" ||
              event.step === "sync_notion"
            ) {
              this.setLiveStep(event.step, {
                status: event.status,
                detail: event.detail,
                elapsedMs: event.elapsedMs,
              });
            }
          } else if (event.type === "result") {
            settled = true;
            port.disconnect();
            resolve(event.data);
          } else if (event.type === "error") {
            settled = true;
            port.disconnect();
            reject(new Error(event.error));
          }
        });

        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          if (!settled) {
            reject(new Error("Stream disconnected before analysis finished."));
          }
        });

        port.postMessage({ type: "START_ANALYZE", payload: data.ticket });
      });

      this.analysis = result;
      this.banner = { kind: "success", text: "Analysis complete. Review draft before inserting." };
      await this.persistTabStates();
      await this.refreshHealthAndMetrics();
    } catch (err) {
      for (const s of this.liveSteps) {
        if (s.status === "running") {
          s.status = "error";
        }
      }
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.loading = false;
      void this.persistTabStates();
      this.render();
    }
  }

  private async handleInsertDraft() {
    const textarea = document.getElementById("draft-reply") as HTMLTextAreaElement | null;
    const replyText = textarea?.value ?? this.analysis?.suggestedReply ?? "";
    if (!replyText) return;

    if (this.analysis) {
      this.analysis.suggestedReply = replyText;
      void this.persistTabStates();
    }

    try {
      const res = await sendBg<{
        isZendesk?: boolean;
        inserted?: boolean;
        ccAdded?: boolean;
        ccStatus?: string;
        method?: string;
        reason?: string;
      }>({
        type: "INSERT_DRAFT_ACTIVE_TAB",
        replyText,
        ccEmail: this.includeCc ? this.defaultZendeskCc : "",
      });
      if (res.inserted) {
        const ccNote =
          this.includeCc && this.defaultZendeskCc
            ? ` • ${res.ccStatus || "CC checked"}`
            : "";
        this.banner = {
          kind: "success",
          text: `Draft inserted (${res.method || "ok"})${ccNote}. Review and click Submit.`,
        };
      } else {
        await navigator.clipboard.writeText(replyText).catch(() => undefined);
        this.banner = {
          kind: "info",
          text: `${res.reason || "Switch to your Zendesk ticket tab with the reply box open."} Copied draft to clipboard.`,
        };
      }
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    }
    void this.persistTabStates();
    this.render();
  }

  private async handleExecute(action: ExecuteTicketAction["action"]) {
    if (!this.analysis) return;

    this.loading = true;
    this.banner = { kind: "info", text: "Executing action..." };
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
      this.banner = { kind: "success", text: res.message };
      await this.refreshHealthAndMetrics();
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleSyncEmailTodos() {
    this.loading = true;
    this.banner = { kind: "info", text: "Scanning unread emails for Notion todos..." };
    this.render();

    try {
      const res = await sendBg<{
        scanned: number;
        todosCreated: number;
        provider: string;
      }>({ type: "SYNC_EMAIL_TODOS" });
      this.banner = {
        kind: "success",
        text: `Scanned ${res.scanned} email(s) via ${res.provider}, created ${res.todosCreated} Notion todo(s).`,
      };
      await this.refreshHealthAndMetrics();
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleSyncDailyRecord() {
    this.loading = true;
    this.banner = { kind: "info", text: "Saving today's record to Notion..." };
    this.render();

    try {
      const res = await sendBg<{ notionRecordUrl: string | null }>({
        type: "SYNC_DAILY_RECORD",
      });
      this.banner = {
        kind: "success",
        text: res.notionRecordUrl
          ? "Daily support record synced to Notion."
          : "Daily metrics calculated (Notion not configured).",
      };
      await this.refreshHealthAndMetrics();
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleCaptureDom() {
    this.loading = true;
    this.banner = { kind: "info", text: "Capturing visible Zendesk DOM structure..." };
    this.render();

    try {
      const res = await sendBg<{ ok: boolean; savedTo: string }>({
        type: "CAPTURE_ZENDESK_DOM",
      });
      this.banner = {
        kind: "success",
        text: `Saved Zendesk DOM snapshot to ${res.savedTo}`,
      };
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleSaveSettings() {
    const urlInput = document.getElementById("cfg-url") as HTMLInputElement | null;
    const secretInput = document.getElementById("cfg-secret") as HTMLInputElement | null;
    const ccInput = document.getElementById("cfg-cc") as HTMLInputElement | null;
    this.backendUrl = urlInput?.value.trim() || "http://127.0.0.1:4000";
    this.apiSecret = secretInput?.value.trim() || "";
    this.defaultZendeskCc = ccInput?.value.trim() || "";

    await chrome.storage.sync.set({
      backendUrl: this.backendUrl,
      apiSecret: this.apiSecret,
      defaultZendeskCc: this.defaultZendeskCc,
    });
    this.banner = { kind: "success", text: "Settings saved." };
    await this.refreshHealthAndMetrics();
  }

  private renderHealthChip(label: string, ok: boolean): string {
    return `<span class="health-chip ${ok ? "ok" : "miss"}">${ok ? ICONS.checkCircle : ICONS.xCircle}<span>${escapeHtml(label)}</span></span>`;
  }

  private renderBanner(): string {
    if (!this.banner) return "";
    const icon =
      this.banner.kind === "success"
        ? ICONS.checkCircle
        : this.banner.kind === "error"
          ? ICONS.xCircle
          : ICONS.helpCircle;
    return `<div class="banner ${this.banner.kind}"><span>${icon}</span><span>${escapeHtml(this.banner.text)}</span></div>`;
  }

  private renderLiveSteps(): string {
    if (this.liveSteps.length === 0) return "";
    const rows = this.liveSteps
      .map((s) => {
        const icon =
          s.status === "running"
            ? ICONS.loader
            : s.status === "done"
              ? ICONS.checkCircle
              : s.status === "error"
                ? ICONS.xCircle
                : ICONS.circleDot;
        return `
          <div class="step-row ${s.status}">
            <div class="step-left">
              <span class="step-icon">${icon}</span>
              <div>
                <div class="step-title">${escapeHtml(s.label)}</div>
                <div class="step-detail">${escapeHtml(s.detail)}</div>
              </div>
            </div>
            ${s.elapsedMs !== undefined ? `<span class="step-time">${s.elapsedMs} ms</span>` : ""}
          </div>
        `;
      })
      .join("");

    const doneCount = this.liveSteps.filter((s) => s.status === "done").length;
    const totalCount = this.liveSteps.length;
    const isCollapsed = this.liveProgressCollapsed;

    return `
      <div class="card${isCollapsed ? " is-collapsed" : ""}">
        <button
          type="button"
          class="card-header-toggle"
          id="btn-toggle-live-progress"
          aria-expanded="${!isCollapsed}"
          aria-controls="live-steps-list"
          title="${isCollapsed ? "Expand Live Progress" : "Collapse Live Progress"}"
        >
          <span class="section-label">${ICONS.sparkles}<span>Live Progress</span></span>
          <span class="card-header-right">
            <span class="pill">${doneCount}/${totalCount}</span>
            <span class="collapse-chevron">${ICONS.chevronDown}</span>
          </span>
        </button>
        ${isCollapsed ? "" : `<div class="steps-list" id="live-steps-list">${rows}</div>`}
      </div>
    `;
  }

  private renderTicketView(): string {
    const order = this.analysis?.order;
    const decision = this.analysis?.decision;
    const decisionIcon =
      decision === "resolve"
        ? ICONS.checkCircle
        : decision === "knock_warehouse"
          ? ICONS.alertTriangle
          : ICONS.helpCircle;
    const decisionLabel =
      decision === "resolve"
        ? "Resolvable"
        : decision === "knock_warehouse"
          ? "Knock Warehouse"
          : "Needs Review";

    return `
      <div class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.ticket}<span>Active Zendesk Ticket</span></span>
          <span class="pill">${this.activeTicketId ? `#${escapeHtml(this.activeTicketId)}` : "No Ticket Open"}</span>
        </div>
        ${
          this.activeTicket?.subject
            ? `<div class="muted" style="font-size:12px;">${escapeHtml(this.activeTicket.subject)}</div>`
            : `<div class="muted" style="font-size:12px;">Open a ticket in Zendesk to inspect order details and generate a reply.</div>`
        }
        <button class="btn btn-primary" id="btn-analyze" ${this.loading ? "disabled" : ""}>
          ${ICONS.sparkles}
          <span>${this.loading ? "Analyzing..." : this.analysis ? "Re-Analyze Ticket" : "Analyze Ticket & Check Shopify"}</span>
        </button>
      </div>

      ${this.renderLiveSteps()}

      ${this.renderBanner()}

      ${
        this.analysis
          ? `
        <div class="card">
          <div class="card-header">
            <span class="section-label">${ICONS.sparkles}<span>AI Triage</span></span>
            <span class="pill ${escapeHtml(this.analysis.decision)}">${decisionIcon}<span>${decisionLabel}</span></span>
          </div>
          <div>${escapeHtml(this.analysis.summary)}</div>
          ${
            this.analysis.notionTrackerUrl
              ? `<a class="link" href="${escapeHtml(this.analysis.notionTrackerUrl)}" target="_blank"><span>Open in Notion Followup Tracker</span>${ICONS.externalLink}</a>`
              : ""
          }
          ${
            this.analysis.notionAnalysisUrl
              ? `<a class="link" href="${escapeHtml(this.analysis.notionAnalysisUrl)}" target="_blank"><span>Open Timestamped Analysis Log</span>${ICONS.externalLink}</a>`
              : ""
          }
        </div>

        <div class="card">
          <div class="card-header">
            <span class="section-label">${ICONS.package}<span>Shopify Order</span></span>
            ${order ? `<span class="pill">${escapeHtml(order.name)}</span>` : ""}
          </div>
          ${
            order
              ? `
            <div><strong>${escapeHtml(order.fulfillmentStatus || "UNFULFILLED")}</strong> &middot; ${escapeHtml(order.financialStatus || "UNKNOWN")}</div>
            <div class="muted">${escapeHtml(order.customerName || "Customer")} (${escapeHtml(order.email || "No email")})</div>
            <div>${order.lineItems.map((i) => `${i.quantity}x ${escapeHtml(i.title)}`).join(", ")}</div>
            ${
              order.tracking.length
                ? `<div>Tracking: ${order.tracking
                    .map((t) =>
                      t.url
                        ? `<a class="link" href="${escapeHtml(t.url)}" target="_blank"><span>${escapeHtml(t.number || "Track")}</span>${ICONS.externalLink}</a>`
                        : escapeHtml(t.number || ""),
                    )
                    .join(", ")}</div>`
                : `<div class="muted">No tracking number yet</div>`
            }
            ${
              order.adminUrl
                ? `<a class="link" href="${escapeHtml(order.adminUrl)}" target="_blank"><span>Open in Shopify Admin</span>${ICONS.externalLink}</a>`
                : ""
            }
          `
              : `<div class="muted">No matching Shopify order found (Order: ${escapeHtml(this.analysis.extractedOrderNumber || "none")}, Email: ${escapeHtml(this.analysis.extractedCustomerEmail || "none")})</div>`
          }
        </div>

        ${
          this.analysis.issue
            ? `
          <div class="card">
            <div class="card-header">
              <span class="section-label">${ICONS.alertTriangle}<span>Detected Issue</span></span>
              <span class="pill">${escapeHtml(this.analysis.issue.priority)} Priority</span>
            </div>
            <div><strong>${escapeHtml(this.analysis.issue.category)}:</strong> ${escapeHtml(this.analysis.issue.reason)}</div>
          </div>
        `
            : ""
        }

        <div class="card">
          <div class="card-header">
            <span class="section-label">${ICONS.clipboard}<span>Draft Reply (Assist Mode)</span></span>
          </div>
          <textarea id="draft-reply">${escapeHtml(this.analysis.suggestedReply)}</textarea>
          ${
            this.defaultZendeskCc
              ? `<label class="cc-toggle">
                  <input type="checkbox" id="chk-include-cc" ${this.includeCc ? "checked" : ""} />
                  <span>Add Zendesk CC: <strong>${escapeHtml(this.defaultZendeskCc)}</strong></span>
                </label>`
              : ""
          }
          <div class="row">
            <button class="btn btn-secondary" id="btn-insert">${ICONS.clipboard}<span>Insert Draft</span></button>
            <button class="btn btn-success" id="btn-resolved" ${this.loading ? "disabled" : ""}>${ICONS.checkCircle}<span>Mark Resolved</span></button>
          </div>
          <button class="btn btn-danger" id="btn-warehouse" ${this.loading ? "disabled" : ""}>
            ${ICONS.truck}
            <span>Knock Warehouse & Log to Notion</span>
          </button>
        </div>
      `
          : ""
      }
    `;
  }

  private renderOpsView(): string {
    const m = this.metrics;
    return `
      ${this.renderBanner()}
      <div class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.calendar}<span>Today's Activity</span></span>
          <span class="pill">${escapeHtml(m?.date ?? "Offline")}</span>
        </div>
        <div class="metrics-grid">
          <div class="metric-box">
            <span class="metric-title">${ICONS.ticket}<span>Tickets</span></span>
            <span class="metric-val">${m ? m.ticketsAnalyzed : "-"}</span>
          </div>
          <div class="metric-box">
            <span class="metric-title">${ICONS.checkCircle}<span>Resolved</span></span>
            <span class="metric-val">${m ? m.autoDraftedResolved : "-"}</span>
          </div>
          <div class="metric-box">
            <span class="metric-title">${ICONS.truck}<span>Warehouse</span></span>
            <span class="metric-val">${m ? m.warehouseKnocked : "-"}</span>
          </div>
          <div class="metric-box">
            <span class="metric-title">${ICONS.listTodo}<span>Todos</span></span>
            <span class="metric-val">${m ? m.todosCreated : "-"}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.mail}<span>Email & Notion Sync</span></span>
        </div>
        <button class="btn btn-primary" id="btn-sync-todos" ${this.loading ? "disabled" : ""}>
          ${ICONS.mail}
          <span>Sync Unread Emails to Notion Todos</span>
        </button>
        <button class="btn btn-secondary" id="btn-sync-daily" ${this.loading ? "disabled" : ""}>
          ${ICONS.calendar}
          <span>Save Today's Record to Notion</span>
        </button>
      </div>
    `;
  }

  private renderSettingsView(): string {
    return `
      ${this.renderBanner()}
      <div class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.settings}<span>Backend Connection</span></span>
        </div>
        <label>
          Backend URL
          <input id="cfg-url" type="text" value="${escapeHtml(this.backendUrl)}" />
        </label>
        <label>
          API Secret (optional)
          <input id="cfg-secret" type="password" value="${escapeHtml(this.apiSecret)}" placeholder="Leave blank if unset" />
        </label>
        <label>
          Default Zendesk CC
          <input id="cfg-cc" type="email" value="${escapeHtml(this.defaultZendeskCc)}" placeholder="mrosenberg@hawkeandco.com" />
        </label>
        <button class="btn btn-primary" id="btn-save">
          ${ICONS.save}
          <span>Save Settings</span>
        </button>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.ticket}<span>Zendesk DOM Diagnostics</span></span>
        </div>
        <div class="muted" style="font-size:12px;">
          Captures the active Zendesk ticket DOM layout so selectors can be tuned precisely for your workspace.
        </div>
        <button class="btn btn-secondary" id="btn-capture-dom" ${this.loading ? "disabled" : ""}>
          ${ICONS.clipboard}
          <span>Capture Zendesk Page Structure</span>
        </button>
      </div>
    `;
  }

  private render() {
    const prevScrollY = window.scrollY;
    const viewHtml =
      this.activeView === "ticket"
        ? this.renderTicketView()
        : this.activeView === "ops"
          ? this.renderOpsView()
          : this.renderSettingsView();

    this.root.innerHTML = `
      <header class="topbar">
        <div class="brand-row">
          <div class="brand">
            <span class="brand-icon">${ICONS.headset}</span>
            <span>ExpressSupports AI</span>
          </div>
          <button class="icon-btn" id="btn-refresh" title="Refresh status and ticket">
            ${ICONS.refresh}
          </button>
        </div>

        <div class="health-strip">
          ${
            this.health
              ? `<div class="health-items">
                  ${this.renderHealthChip("AI", this.health.nvidiaConfigured)}
                  ${this.renderHealthChip("Shopify", this.health.shopifyConfigured)}
                  ${this.renderHealthChip("Notion", this.health.notionConfigured)}
                  ${this.renderHealthChip(this.health.emailProvider.toUpperCase(), this.health.emailConfigured)}
                </div>`
              : `<span class="health-chip miss">${ICONS.xCircle}<span>Backend offline (${escapeHtml(this.healthError || "Start server")})</span></span>`
          }
        </div>

        <nav class="tabs">
          <button class="tab-btn ${this.activeView === "ticket" ? "active" : ""}" data-tab="ticket">
            ${ICONS.ticket}<span>Ticket</span>
          </button>
          <button class="tab-btn ${this.activeView === "ops" ? "active" : ""}" data-tab="ops">
            ${ICONS.listTodo}<span>Daily & Mail</span>
          </button>
          <button class="tab-btn ${this.activeView === "settings" ? "active" : ""}" data-tab="settings">
            ${ICONS.settings}<span>Settings</span>
          </button>
        </nav>
      </header>

      <main class="content">
        ${viewHtml}
      </main>
    `;

    this.root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeView = btn.dataset.tab as ActiveTabView;
        this.render();
      });
    });

    document.getElementById("btn-refresh")?.addEventListener("click", () => {
      void Promise.all([this.refreshHealthAndMetrics(), this.refreshActiveTicket()]);
    });
    document.getElementById("btn-toggle-live-progress")?.addEventListener("click", () => {
      const draftEl = document.getElementById("draft-reply") as HTMLTextAreaElement | null;
      if (draftEl && this.analysis) {
        this.analysis.suggestedReply = draftEl.value;
      }
      this.liveProgressCollapsed = !this.liveProgressCollapsed;
      this.render();
    });
    document.getElementById("btn-analyze")?.addEventListener("click", () => void this.handleAnalyze());
    document.getElementById("btn-insert")?.addEventListener("click", () => void this.handleInsertDraft());
    document.getElementById("chk-include-cc")?.addEventListener("change", (e) => {
      this.includeCc = (e.target as HTMLInputElement).checked;
    });
    document.getElementById("draft-reply")?.addEventListener("input", (e) => {
      if (this.analysis) {
        this.analysis.suggestedReply = (e.target as HTMLTextAreaElement).value;
        void this.persistTabStates();
      }
    });
    document.getElementById("btn-resolved")?.addEventListener("click", () => void this.handleExecute("mark_resolved"));
    document.getElementById("btn-warehouse")?.addEventListener("click", () => void this.handleExecute("knock_warehouse"));
    document.getElementById("btn-sync-todos")?.addEventListener("click", () => void this.handleSyncEmailTodos());
    document.getElementById("btn-sync-daily")?.addEventListener("click", () => void this.handleSyncDailyRecord());
    document.getElementById("btn-save")?.addEventListener("click", () => void this.handleSaveSettings());
    document.getElementById("btn-capture-dom")?.addEventListener("click", () => void this.handleCaptureDom());
    window.scrollTo(0, prevScrollY);
  }
}

void new SidebarController().init();
