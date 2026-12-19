import {
  dataUrlsToEmailAttachments,
  sanitizeErrorText,
  type AnalyzeStepId,
  type AnalyzeStreamEvent,
  type DailyMetrics,
  type ExecuteTicketAction,
  type ExecuteTicketActionResponse,
  type TicketAnalysisResult,
  type ZendeskTicketPayload,
} from "@express-supports/shared";
import { ICONS } from "./icons.js";

interface LiveStep {
  id: AnalyzeStepId;
  label: string;
  status: "pending" | "running" | "done" | "warning" | "error";
  detail: string;
  elapsedMs?: number;
}

interface BannerState {
  kind: "info" | "success" | "warning" | "error";
  text: string;
  actionLabel?: string;
  actionUrl?: string;
}

interface ExtensionLogEntry {
  id: string;
  timestamp: string;
  level: "error" | "warn" | "info";
  source: "serviceWorker" | "content" | "sidebar";
  message: string;
  detail?: string;
}

interface TabSessionState {
  tabId: number;
  url: string | null;
  ticketId: string | null;
  ticket: ZendeskTicketPayload | null;
  analysis: TicketAnalysisResult | null;
  liveSteps: LiveStep[];
  liveProgressCollapsed: boolean;
  deliveryCollapsed?: boolean;
  customInstruction?: string;
  banner: BannerState | null;
}

const SESSION_STORAGE_KEY = "es_tab_states_v1";
const DEFAULT_BACKEND_URL = "https://express-supports-api.blockforgetech-c34.workers.dev";
const FOLLOWUP_SHEET_URL =
  "https://docs.google.com/spreadsheets/d/1a9-5g2-1o4PpANe3kI_0DWSOY85yxvE7Gvq9slC5ZLw/edit?gid=0#gid=0";

interface HealthResponse {
  ok: boolean;
  emailProvider: string;
  emailConfigured: boolean;
  notionConfigured: boolean;
  nvidiaConfigured: boolean;
  shopifyConfigured: boolean;
  shopifyStore?: string | null;
  stockLocation?: string;
  aiModel?: string;
  brandName?: string;
  agentName?: string;
  warehouseContacts?: {
    orderStatusPrimary: string[];
    njWarehouseTo: string[];
    njWarehouseCc: string[];
    returnsTo: string[];
    warehouseManager: string;
    ceo: string;
    mandatoryCc: string[];
  };
}

type ActiveTabView = "ticket" | "ops" | "settings";
type ThemeMode = "light" | "dark";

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

function formatDraftCount(text: string): string {
  const trimmed = text.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const chars = text.length;
  return `${words}w · ${chars}c`;
}

function formatMs(ms: number): string {
  return `${ms.toLocaleString()} ms`;
}

function formatEmailProvider(provider: string | undefined | null): string {
  const raw = (provider || "gmail").trim().toLowerCase();
  if (raw === "gmail") return "Gmail";
  if (raw === "outlook") return "Outlook";
  if (raw === "google") return "Gmail";
  return raw.toUpperCase();
}

class SidebarController {
  private root = document.getElementById("app")!;
  private activeView: ActiveTabView = "ticket";
  private theme: ThemeMode = "light";
  private healthExpanded: boolean | null = null;
  private showApiSecret = false;
  private loading = false;
  private health: HealthResponse | null = null;
  private healthError = "";
  private metrics: DailyMetrics | null = null;
  private activeTabId: number | null = null;
  private activeTabUrl: string | null = null;
  private activeTicketId: string | null = null;
  private activeTicket: ZendeskTicketPayload | null = null;
  private analysis: TicketAnalysisResult | null = null;
  private customInstruction = "";
  private liveSteps: LiveStep[] = [];
  private liveProgressCollapsed = true;
  private deliveryCollapsed = true;
  private draftEmailCollapsed = false;
  private openStockIndexes = new Set<number>();
  private banner: BannerState | null = null;

  private getShopifyInstallUrl(): string {
    const base = (this.backendUrl || DEFAULT_BACKEND_URL).replace(/\/+$/, "");
    return `${base}/api/shopify/install`;
  }

  private isShopifyAuthErrorText(text: string): boolean {
    return /shopify.*(oauth|invalid_grant|refresh_token|unauthorized|session expired|authentication failed|401)/i.test(
      text,
    );
  }
  private tabStates = new Map<number, TabSessionState>();
  private backendUrl = DEFAULT_BACKEND_URL;
  private apiSecret = "";
  private defaultZendeskCc = "mrosenberg@hawkeandco.com";
  private includeCc = true;
  private expandLiveProgressDefault = false;
  private expandDeliveryDefault = false;
  private expandDraftEmailDefault = true;
  private copiedDraft = false;
  private copyResetTimer: number | null = null;
  private copiedWarehouseLabel: string | null = null;
  private whCopyResetTimer: number | null = null;
  private extensionLogs: ExtensionLogEntry[] = [];
  private refreshTicketTimer: number | null = null;

  private applyTheme() {
    document.documentElement.dataset.theme = this.theme;
  }

  private async setTheme(next: ThemeMode) {
    if (this.theme === next) return;
    this.syncDraftFromDom();
    this.syncSettingsFromDom();
    this.theme = next;
    this.applyTheme();
    try {
      await chrome.storage.sync.set({ theme: this.theme });
    } catch {
      // ignore storage errors
    }
    this.render();
  }

  async init() {
    window.addEventListener("error", (event) => {
      void sendBg({
        type: "LOG_EXTENSION_EVENT",
        level: "error",
        source: "sidebar",
        message: event.message || "Uncaught sidebar error",
        detail: event.filename ? `${event.filename}:${event.lineno}` : undefined,
      }).catch(() => undefined);
    });
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      void sendBg({
        type: "LOG_EXTENSION_EVENT",
        level: "error",
        source: "sidebar",
        message: reason instanceof Error ? reason.message : String(reason || "Unhandled sidebar rejection"),
      }).catch(() => undefined);
    });
    const stored = await chrome.storage.sync.get({
      backendUrl: DEFAULT_BACKEND_URL,
      apiSecret: "",
      defaultZendeskCc: "mrosenberg@hawkeandco.com",
      includeCcDefault: true,
      expandLiveProgressDefault: false,
      expandDeliveryDefault: false,
      expandDraftEmailDefault: true,
      theme: "light",
    });
    this.backendUrl = String(stored.backendUrl || DEFAULT_BACKEND_URL);
    this.apiSecret = String(stored.apiSecret || "");
    this.defaultZendeskCc = String(
      stored.defaultZendeskCc ?? "mrosenberg@hawkeandco.com",
    );
    this.includeCc = Boolean(stored.includeCcDefault);
    this.expandLiveProgressDefault = Boolean(stored.expandLiveProgressDefault);
    this.expandDeliveryDefault = Boolean(stored.expandDeliveryDefault);
    this.expandDraftEmailDefault = Boolean(stored.expandDraftEmailDefault);
    this.theme = stored.theme === "dark" ? "dark" : "light";
    this.applyTheme();

    this.liveProgressCollapsed = !this.expandLiveProgressDefault;
    this.deliveryCollapsed = !this.expandDeliveryDefault;
    this.draftEmailCollapsed = !this.expandDraftEmailDefault;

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

    chrome.tabs.onActivated.addListener(() => this.scheduleRefreshActiveTicket());
    chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
      if (changeInfo.url || changeInfo.status === "complete") {
        this.scheduleRefreshActiveTicket();
      }
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      this.tabStates.delete(tabId);
      void this.persistTabStates();
    });
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "TICKET_URL_CHANGED") {
        this.scheduleRefreshActiveTicket();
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
        deliveryCollapsed: this.deliveryCollapsed,
        customInstruction: this.customInstruction,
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
    await this.refreshExtensionLogs();
    this.render();
  }

  private async refreshExtensionLogs() {
    try {
      const logs = await sendBg<ExtensionLogEntry[]>({ type: "GET_EXTENSION_LOGS" });
      this.extensionLogs = Array.isArray(logs) ? logs : [];
    } catch {
      this.extensionLogs = Array.isArray(this.extensionLogs) ? this.extensionLogs : [];
    }
  }

  private async handleCopyLogs() {
    await this.refreshExtensionLogs();
    const text =
      this.extensionLogs.length > 0
        ? this.extensionLogs
            .map(
              (l) =>
                `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}${l.detail ? ` — ${l.detail}` : ""}`,
            )
            .join("\n")
        : "No extension errors logged.";
    await navigator.clipboard.writeText(text).catch(() => undefined);
    this.banner = { kind: "success", text: `Copied ${this.extensionLogs.length} log entry(ies).` };
    this.render();
  }

  private async handleClearLogs() {
    await sendBg({ type: "CLEAR_EXTENSION_LOGS" }).catch(() => undefined);
    this.extensionLogs = [];
    this.banner = { kind: "success", text: "Cleared extension logs." };
    this.render();
  }

  private scheduleRefreshActiveTicket() {
    if (this.refreshTicketTimer !== null) {
      window.clearTimeout(this.refreshTicketTimer);
    }
    this.refreshTicketTimer = window.setTimeout(() => {
      this.refreshTicketTimer = null;
      void this.refreshActiveTicket();
    }, 180);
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
        this.liveSteps = Array.isArray(savedForTab.liveSteps) ? savedForTab.liveSteps : [];
        this.liveProgressCollapsed = savedForTab.liveProgressCollapsed;
        this.deliveryCollapsed = savedForTab.deliveryCollapsed ?? true;
        this.customInstruction = savedForTab.customInstruction ?? "";
        this.banner = savedForTab.banner;
      } else if (data.ticketId !== this.activeTicketId || data.tabId !== this.activeTabId) {
        // Ticket URL actually changed (or switched to another Zendesk ticket tab without saved state)
        this.activeTicketId = data.ticketId;
        this.activeTicket = data.ticket;
        this.analysis = null;
        this.customInstruction = "";
        this.liveSteps = [];
        this.liveProgressCollapsed = !this.expandLiveProgressDefault;
        this.deliveryCollapsed = !this.expandDeliveryDefault;
        this.draftEmailCollapsed = !this.expandDraftEmailDefault;
        this.openStockIndexes.clear();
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
    this.deliveryCollapsed = !this.expandDeliveryDefault;
    this.draftEmailCollapsed = !this.expandDraftEmailDefault;
    this.openStockIndexes.clear();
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
      }>({ type: "GET_ACTIVE_TICKET", includeHistory: true });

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
      const priorCount = data.ticket.previousTickets?.length ?? 0;
      const sideCount = data.ticket.sideConversations?.length ?? 0;
      const historyParts = [
        `${data.ticket.messages.length} msg(s)`,
        ...(priorCount > 0 ? [`${priorCount} prior ticket(s)`] : []),
        ...(sideCount > 0 ? [`${sideCount} side thread(s)`] : []),
        `${imgCount} image(s)`,
      ];
      this.setLiveStep("read_zendesk", {
        status: "done",
        detail: `Ticket #${data.ticket.ticketId} • ${historyParts.join(" • ")} • ${data.ticket.customerEmail || "no email"}`,
        elapsedMs: Date.now() - tRead,
      });

      this.syncDraftFromDom();
      const instruction = this.customInstruction.trim();
      const analyzePayload: ZendeskTicketPayload = instruction
        ? { ...data.ticket, customInstruction: instruction }
        : data.ticket;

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

        port.postMessage({ type: "START_ANALYZE", payload: analyzePayload });
      });

      this.analysis = result;
      this.liveProgressCollapsed = !this.expandLiveProgressDefault;
      if (result.shopifyError) {
        const reauth = Boolean(
          result.shopifyError.reauthRequired ||
            this.isShopifyAuthErrorText(result.shopifyError.message),
        );
        this.banner = {
          kind: "warning",
          text: reauth
            ? "Shopify session expired — analysis ran without order data. Click Reconnect Shopify to restore access."
            : `Analysis completed without Shopify order data: ${sanitizeErrorText(result.shopifyError.message)}`,
          ...(reauth
            ? {
                actionLabel: "Reconnect Shopify",
                actionUrl: this.getShopifyInstallUrl(),
              }
            : {}),
        };
      } else {
        this.banner = { kind: "success", text: "Analysis complete. Review draft before inserting." };
      }
      await this.persistTabStates();
      await this.refreshHealthAndMetrics();
    } catch (err) {
      for (const s of this.liveSteps) {
        if (s.status === "running") {
          s.status = "error";
        }
      }
      const cleanErr = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      const isShopifyAuth = this.isShopifyAuthErrorText(cleanErr);
      this.banner = {
        kind: "error",
        text: isShopifyAuth
          ? "Shopify OAuth session expired (invalid_grant). Click Reconnect Shopify to re-authorize."
          : cleanErr,
        ...(isShopifyAuth
          ? {
              actionLabel: "Reconnect Shopify",
              actionUrl: this.getShopifyInstallUrl(),
            }
          : {}),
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

    const attachments = dataUrlsToEmailAttachments(
      this.activeTicket?.images ?? [],
      `ticket-${this.analysis.ticketId}`,
    );

    const payload: ExecuteTicketAction = {
      ticketId: this.analysis.ticketId,
      action,
      orderNumber: this.analysis.extractedOrderNumber,
      customerEmail: this.analysis.extractedCustomerEmail,
      issue: this.analysis.issue ?? undefined,
      warehouseNotes: this.analysis.summary,
      ...(attachments.length > 0 ? { attachments } : {}),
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

  private syncSettingsFromDom() {
    const urlInput = document.getElementById("cfg-url") as HTMLInputElement | null;
    const secretInput = document.getElementById("cfg-secret") as HTMLInputElement | null;
    const ccInput = document.getElementById("cfg-cc") as HTMLInputElement | null;
    const incCcInput = document.getElementById("cfg-include-cc") as HTMLInputElement | null;
    const expLiveInput = document.getElementById("cfg-exp-live") as HTMLInputElement | null;
    const expDelivInput = document.getElementById("cfg-exp-delivery") as HTMLInputElement | null;
    const expDraftInput = document.getElementById("cfg-exp-draft") as HTMLInputElement | null;

    if (urlInput) this.backendUrl = urlInput.value.trim() || DEFAULT_BACKEND_URL;
    if (secretInput) this.apiSecret = secretInput.value.trim();
    if (ccInput) this.defaultZendeskCc = ccInput.value.trim();
    if (incCcInput) this.includeCc = incCcInput.checked;
    if (expLiveInput) this.expandLiveProgressDefault = expLiveInput.checked;
    if (expDelivInput) this.expandDeliveryDefault = expDelivInput.checked;
    if (expDraftInput) this.expandDraftEmailDefault = expDraftInput.checked;
  }

  private async handleSaveSettings() {
    this.syncSettingsFromDom();

    this.liveProgressCollapsed = !this.expandLiveProgressDefault;
    this.deliveryCollapsed = !this.expandDeliveryDefault;
    this.draftEmailCollapsed = !this.expandDraftEmailDefault;

    await chrome.storage.sync.set({
      backendUrl: this.backendUrl,
      apiSecret: this.apiSecret,
      defaultZendeskCc: this.defaultZendeskCc,
      includeCcDefault: this.includeCc,
      expandLiveProgressDefault: this.expandLiveProgressDefault,
      expandDeliveryDefault: this.expandDeliveryDefault,
      expandDraftEmailDefault: this.expandDraftEmailDefault,
      theme: this.theme,
    });
    this.banner = { kind: "success", text: "Settings & preferences saved." };
    await this.refreshHealthAndMetrics();
  }

  private async handleTestConnection() {
    this.loading = true;
    this.banner = { kind: "info", text: "Testing backend connection..." };
    this.render();
    try {
      await this.handleSaveSettings();
      if (this.health?.ok) {
        const ready = [
          this.health.nvidiaConfigured,
          this.health.shopifyConfigured,
          this.health.notionConfigured,
          this.health.emailConfigured,
        ].filter(Boolean).length;
        this.banner = {
          kind: "success",
          text: `Connected to ${this.backendUrl} (${ready}/4 integrations ready).`,
        };
      } else {
        this.banner = {
          kind: "error",
          text: this.healthError || "Backend unreachable.",
        };
      }
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleClearCache() {
    this.tabStates.clear();
    this.analysis = null;
    this.liveSteps = [];
    try {
      await chrome.storage.session.remove(SESSION_STORAGE_KEY);
    } catch {
      // ignore
    }
    this.banner = { kind: "success", text: "Cleared cached ticket analyses." };
    this.render();
  }

  private syncDraftFromDom() {
    const instrEl = document.getElementById("agent-instruction") as HTMLTextAreaElement | null;
    if (instrEl) {
      this.customInstruction = instrEl.value;
    }
    const draftEl = document.getElementById("draft-reply") as HTMLTextAreaElement | null;
    if (draftEl && this.analysis) {
      this.analysis.suggestedReply = draftEl.value;
    }
    if (this.analysis?.draftEmail) {
      const toEl = document.getElementById("draft-email-to") as HTMLInputElement | null;
      const ccEl = document.getElementById("draft-email-cc") as HTMLInputElement | null;
      const subjectEl = document.getElementById("draft-email-subject") as HTMLInputElement | null;
      const bodyEl = document.getElementById("draft-email-body") as HTMLTextAreaElement | null;
      if (toEl) this.analysis.draftEmail.to = toEl.value.trim() || null;
      if (ccEl) this.analysis.draftEmail.cc = ccEl.value.trim() || null;
      if (subjectEl) this.analysis.draftEmail.subject = subjectEl.value;
      if (bodyEl) this.analysis.draftEmail.body = bodyEl.value;
    }
  }

  private async handleSaveEmailDraft() {
    this.syncDraftFromDom();
    const draft = this.analysis?.draftEmail;
    if (!draft) return;

    const to = (draft.to ?? "").trim();
    const subject = draft.subject.trim();
    const text = draft.body.trim();
    if (!to) {
      this.banner = { kind: "error", text: "Enter a recipient email in 'To' before saving draft." };
      this.render();
      return;
    }
    if (!subject || !text) {
      this.banner = { kind: "error", text: "Subject and email body are required." };
      this.render();
      return;
    }

    this.loading = true;
    this.banner = { kind: "info", text: "Creating email draft..." };
    this.render();

    const attachments = dataUrlsToEmailAttachments(
      this.activeTicket?.images ?? [],
      `ticket-${this.analysis?.ticketId || "image"}`,
    );

    try {
      const res = await sendBg<{
        provider: string;
        id: string;
        webUrl: string | null;
      }>({
        type: "CREATE_EMAIL_DRAFT",
        payload: {
          to,
          ...(draft.cc ? { cc: draft.cc } : {}),
          subject,
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      });
      if (this.analysis) {
        this.analysis.emailDraftId = res.id;
        this.analysis.emailDraftUrl = res.webUrl;
        void this.persistTabStates();
      }
      this.banner = {
        kind: "success",
        text: `Draft email saved to ${formatEmailProvider(res.provider)} Drafts.`,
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

  private async handleCopyEmailDraft() {
    this.syncDraftFromDom();
    const draft = this.analysis?.draftEmail;
    if (!draft) return;
    const text = `Subject: ${draft.subject}\n\n${draft.body}`;
    await navigator.clipboard.writeText(text).catch(() => undefined);
    this.banner = { kind: "success", text: "Draft email copied to clipboard." };
    this.render();
  }

  private async handleOpenAxiomErp() {
    const orderNum =
      this.analysis?.order?.name || this.analysis?.extractedOrderNumber || "";
    if (orderNum) {
      await navigator.clipboard.writeText(orderNum.replace(/^#/, "")).catch(() => undefined);
    }
    try {
      const res = await sendBg<{
        ok: boolean;
        launchedWith: string;
        host: string | null;
      }>({ type: "OPEN_AXIOM_ERP" });
      this.banner = {
        kind: "success",
        text: `Opened Axiom ERP (${res.launchedWith})${orderNum ? ` • Copied ${orderNum}` : ""}.`,
      };
    } catch (err) {
      this.banner = {
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      };
    }
    this.render();
  }

  private async handleCopyDraft() {
    const textarea = document.getElementById("draft-reply") as HTMLTextAreaElement | null;
    const replyText = textarea?.value ?? this.analysis?.suggestedReply ?? "";
    if (!replyText) return;

    if (this.analysis) {
      this.analysis.suggestedReply = replyText;
      void this.persistTabStates();
    }

    await navigator.clipboard.writeText(replyText).catch(() => undefined);
    this.copiedDraft = true;

    const btn = document.getElementById("btn-copy-draft");
    if (btn) {
      btn.classList.add("copied");
      btn.innerHTML = `${ICONS.check}<span>Copied</span>`;
    }

    if (this.copyResetTimer !== null) {
      window.clearTimeout(this.copyResetTimer);
    }
    this.copyResetTimer = window.setTimeout(() => {
      this.copiedDraft = false;
      this.copyResetTimer = null;
      const currentBtn = document.getElementById("btn-copy-draft");
      if (currentBtn) {
        currentBtn.classList.remove("copied");
        currentBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`;
      }
    }, 1800);
  }

  private formatOrderTotal(totalPrice: string | null, currencyCode: string | null): string {
    if (!totalPrice) return "";
    const parsed = Number(totalPrice);
    const code = currencyCode ? ` ${currencyCode}` : "";
    if (!Number.isNaN(parsed)) {
      const symbol = !currencyCode || currencyCode === "USD" ? "$" : "";
      return `${symbol}${parsed.toFixed(2)}${code}`;
    }
    return `${totalPrice}${code}`;
  }

  private formatShortDate(iso: string | null | undefined): string {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  private renderSwitchRow(
    id: string,
    checked: boolean,
    labelHtml: string,
  ): string {
    return `
      <label class="switch-row" for="${id}">
        <span class="switch-label">${labelHtml}</span>
        <span class="switch-control">
          <input type="checkbox" class="switch-input" id="${id}" ${checked ? "checked" : ""} />
          <span class="switch-track"><span class="switch-thumb"></span></span>
        </span>
      </label>
    `;
  }

  private renderDeliveryCard(order: NonNullable<TicketAnalysisResult["order"]>): string {
    const delivery = order.delivery;
    const fulfillments = delivery?.fulfillments ?? [];
    const primary = fulfillments[0] ?? null;
    const shippingMethod = delivery?.shippingMethod || "";

    const rawStatus =
      primary?.displayStatus ||
      primary?.status ||
      order.fulfillmentStatus ||
      "UNFULFILLED";
    const statusLabel = rawStatus.replace(/_/g, " ").toUpperCase();
    const statusCls =
      /DELIVERED/.test(statusLabel)
        ? "ok"
        : /TRANSIT|OUT FOR DELIVERY|ATTEMPTED/.test(statusLabel)
          ? "info"
          : "warn";

    const trackingList =
      fulfillments.flatMap((f) => f.tracking).length > 0
        ? fulfillments.flatMap((f) => f.tracking)
        : order.tracking;

    const latestEvent =
      fulfillments.map((f) => f.latestEvent).find((e) => Boolean(e)) ?? null;

    const addr = delivery?.address;
    const addressLines: string[] = [];
    if (addr?.name) addressLines.push(addr.name);
    const street = [addr?.address1, addr?.address2].filter(Boolean).join(", ");
    if (street) addressLines.push(street);
    const cityLine = [
      [addr?.city, addr?.provinceCode].filter(Boolean).join(", "),
      addr?.zip,
      addr?.countryCode,
    ]
      .filter(Boolean)
      .join(" ");
    if (cityLine) addressLines.push(cityLine);

    const deliveredOrEstLabel = primary?.deliveredAt
      ? "Delivered"
      : primary?.estimatedDeliveryAt
        ? "Est. Delivery"
        : "Delivered";
    const deliveredOrEstValue = primary?.deliveredAt
      ? this.formatShortDate(primary.deliveredAt)
      : primary?.estimatedDeliveryAt
        ? this.formatShortDate(primary.estimatedDeliveryAt)
        : "Pending";

    const isCollapsed = this.deliveryCollapsed;

    return `
      <section class="card card-inspector${isCollapsed ? " is-collapsed" : ""}">
        <button
          type="button"
          class="card-header-toggle"
          id="btn-toggle-delivery"
          aria-expanded="${!isCollapsed}"
          aria-controls="delivery-card-body"
          title="${isCollapsed ? "Expand Delivery Information" : "Collapse Delivery Information"}"
        >
          <span class="section-label">${ICONS.truck}<span>Delivery Info</span></span>
          <span class="card-header-right">
            ${shippingMethod ? `<span class="pill pill-muted">${escapeHtml(shippingMethod)}</span>` : ""}
            <span class="status-tag ${statusCls}">${escapeHtml(statusLabel)}</span>
            <span class="collapse-chevron">${ICONS.chevronDown}</span>
          </span>
        </button>

        ${
          isCollapsed
            ? ""
            : `<div class="delivery-body" id="delivery-card-body">
        <div class="delivery-grid">
          <div class="delivery-cell">
            <span class="delivery-label">Ordered</span>
            <span class="delivery-value mono">${escapeHtml(this.formatShortDate(order.createdAt))}</span>
          </div>
          <div class="delivery-cell">
            <span class="delivery-label">Fulfilled</span>
            <span class="delivery-value mono">${escapeHtml(primary?.createdAt ? this.formatShortDate(primary.createdAt) : "Not yet")}</span>
          </div>
          <div class="delivery-cell">
            <span class="delivery-label">In Transit</span>
            <span class="delivery-value mono">${escapeHtml(primary?.inTransitAt ? this.formatShortDate(primary.inTransitAt) : "No carrier scan")}</span>
          </div>
          <div class="delivery-cell">
            <span class="delivery-label">${escapeHtml(deliveredOrEstLabel)}</span>
            <span class="delivery-value mono">${escapeHtml(deliveredOrEstValue)}</span>
          </div>
        </div>

        ${
          latestEvent?.message
            ? `<div class="delivery-event">
                <div class="delivery-event-msg">${escapeHtml(latestEvent.message)}</div>
                <div class="delivery-event-meta">${escapeHtml([latestEvent.location, this.formatShortDate(latestEvent.happenedAt)].filter((x) => x && x !== "—").join(" · "))}</div>
              </div>`
            : ""
        }

        ${
          trackingList.length > 0
            ? `<div class="link-chips">
                ${trackingList
                  .map((t) =>
                    t.url
                      ? `<a class="link-chip mono" href="${escapeHtml(t.url)}" target="_blank">${ICONS.truck}<span>${escapeHtml(t.company ? `${t.company}: ` : "")}${escapeHtml(t.number || "Track")}</span>${ICONS.externalLink}</a>`
                      : `<span class="meta-badge mono">${ICONS.truck}<span>${escapeHtml(t.company ? `${t.company}: ` : "")}${escapeHtml(t.number || "Tracking")}</span></span>`,
                  )
                  .join("")}
              </div>`
            : `<div class="muted" style="font-size:11.5px;">No carrier tracking number yet</div>`
        }

        ${
          addressLines.length > 0
            ? `<div class="delivery-address">
                <span class="delivery-label">Ship To</span>
                <div class="delivery-address-lines">${addressLines.map((l) => escapeHtml(l)).join("<br />")}</div>
              </div>`
            : order.shippingSummary
              ? `<div class="delivery-address">
                  <span class="delivery-label">Destination</span>
                  <div class="delivery-address-lines">${escapeHtml(order.shippingSummary)}</div>
                </div>`
              : ""
        }
        </div>`
        }
      </section>
    `;
  }

  private renderTriageTodosCard(): string {
    const todos = this.analysis?.todos ?? [];
    if (todos.length === 0) return "";
    const urls = this.analysis?.notionTodoUrls ?? [];

    const itemsHtml = todos
      .map((t, idx) => {
        const url = urls[idx] ?? null;
        const prioCls = `priority-${escapeHtml(t.priority.toLowerCase())}`;
        return `
          <div class="triage-todo-item">
            <div class="triage-todo-top">
              <span class="pill ${prioCls}">${escapeHtml(t.priority)}</span>
              <span class="triage-todo-task">${escapeHtml(t.task)}</span>
            </div>
            ${
              t.notes || t.dueDate || url
                ? `<div class="triage-todo-meta">
                    ${t.notes ? `<span class="triage-todo-notes">${escapeHtml(t.notes)}</span>` : ""}
                    <span class="triage-todo-links">
                      ${t.dueDate ? `<span class="mono">Due ${escapeHtml(t.dueDate)}</span>` : ""}
                      ${url ? `<a class="link-chip" href="${escapeHtml(url)}" target="_blank"><span>Notion</span>${ICONS.externalLink}</a>` : ""}
                    </span>
                  </div>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    return `
      <section class="card card-inspector">
        <div class="card-header">
          <span class="section-label">${ICONS.listTodo}<span>Action Todos</span></span>
          <span class="pill mono">${todos.length} ${todos.length === 1 ? "task" : "tasks"}</span>
        </div>
        <div class="triage-todos-list">${itemsHtml}</div>
      </section>
    `;
  }

  private renderDraftEmailCard(): string {
    const draft = this.analysis?.draftEmail;
    if (!draft) return "";

    const isCollapsed = this.draftEmailCollapsed;
    const audienceLabel =
      draft.audience === "warehouse"
        ? "Warehouse"
        : draft.audience === "internal"
          ? "Internal"
          : "Customer";
    const draftUrl = this.analysis?.emailDraftUrl ?? null;
    const providerLabel = formatEmailProvider(this.health?.emailProvider);
    const imageCount = this.activeTicket?.images?.length ?? 0;

    return `
      <section class="card card-inspector${isCollapsed ? " is-collapsed" : ""}">
        <button
          type="button"
          class="card-header-toggle"
          id="btn-toggle-draft-email"
          aria-expanded="${!isCollapsed}"
          aria-controls="draft-email-card-body"
          title="${isCollapsed ? "Expand Draft Email" : "Collapse Draft Email"}"
        >
          <span class="section-label">${ICONS.mail}<span>Internal Draft Email</span></span>
          <span class="card-header-right">
            <span class="pill ${draft.audience === "warehouse" ? "knock_warehouse" : "resolve"}">${audienceLabel}</span>
            ${draftUrl ? `<span class="status-tag ok">Saved</span>` : ""}
            <span class="collapse-chevron">${ICONS.chevronDown}</span>
          </span>
        </button>

        ${
          isCollapsed
            ? ""
            : `<div class="draft-email-body" id="draft-email-card-body">
                <div class="mail-composer-box">
                  <label class="mail-header-row">
                    <span class="mail-header-label">To</span>
                    <input id="draft-email-to" class="mail-header-input mono" type="text" value="${escapeHtml(draft.to ?? "")}" placeholder="recipient@example.com" />
                  </label>
                  <label class="mail-header-row">
                    <span class="mail-header-label">CC</span>
                    <input id="draft-email-cc" class="mail-header-input mono" type="text" value="${escapeHtml(draft.cc ?? "")}" placeholder="Optional CC recipients" />
                  </label>
                  <label class="mail-header-row">
                    <span class="mail-header-label">Subject</span>
                    <input id="draft-email-subject" class="mail-header-input" type="text" value="${escapeHtml(draft.subject)}" placeholder="Subject line" />
                  </label>
                  <textarea id="draft-email-body" class="mail-body-textarea">${escapeHtml(draft.body)}</textarea>
                </div>
                ${
                  imageCount > 0
                    ? `<div class="attachment-pill">
                        ${ICONS.paperclip}
                        <span>${imageCount} ticket ${imageCount === 1 ? "image" : "images"} will attach</span>
                      </div>`
                    : ""
                }
                <div class="row">
                  <button type="button" class="btn btn-secondary" id="btn-copy-email-draft">
                    ${ICONS.copy}
                    <span>Copy Email</span>
                  </button>
                  <button type="button" class="btn btn-primary" id="btn-save-email-draft" ${this.loading ? "disabled" : ""}>
                    ${ICONS.mail}
                    <span>${draftUrl ? `Re-Save ${providerLabel} Draft` : `Save ${providerLabel} Draft`}</span>
                  </button>
                </div>
                ${
                  draftUrl
                    ? `<div class="link-chips">
                        <a class="link-chip" href="${escapeHtml(draftUrl)}" target="_blank">${ICONS.mail}<span>Open Draft in ${providerLabel}</span>${ICONS.externalLink}</a>
                      </div>`
                    : ""
                }
              </div>`
        }
      </section>
    `;
  }

  private renderHealthChip(label: string, ok: boolean): string {
    return `<span class="health-chip ${ok ? "ok" : "miss"}"><span class="health-chip-dot"></span><span>${escapeHtml(label)}</span></span>`;
  }

  private renderBanner(): string {
    if (!this.banner) return "";
    const icon =
      this.banner.kind === "success"
        ? ICONS.checkCircle
        : this.banner.kind === "warning"
          ? ICONS.alertTriangle
          : this.banner.kind === "error"
            ? ICONS.xCircle
            : ICONS.helpCircle;
    return `
      <div class="banner ${this.banner.kind}" role="status">
        <div class="banner-main">
          <span class="banner-icon">${icon}</span>
          <div class="banner-content">
            <span class="banner-text">${escapeHtml(this.banner.text)}</span>
            ${
              this.banner.actionUrl && this.banner.actionLabel
                ? `<div class="banner-actions">
                    <a class="banner-action-link" href="${escapeHtml(this.banner.actionUrl)}" target="_blank" rel="noopener noreferrer">
                      <span>${escapeHtml(this.banner.actionLabel)}</span>
                      ${ICONS.externalLink}
                    </a>
                  </div>`
                : ""
            }
          </div>
        </div>
        <button type="button" class="banner-close" id="btn-dismiss-banner" aria-label="Dismiss notification" title="Dismiss">
          ${ICONS.close}
        </button>
      </div>
    `;
  }

  private renderLiveSteps(): string {
    const steps = Array.isArray(this.liveSteps) ? this.liveSteps : [];
    if (steps.length === 0) return "";
    const rows = this.liveSteps
      .map((s) => {
        const icon =
          s.status === "running"
            ? ICONS.loader
            : s.status === "done"
              ? ICONS.checkCircle
              : s.status === "warning"
                ? ICONS.alertTriangle
                : s.status === "error"
                  ? ICONS.xCircle
                  : ICONS.circleDot;
        return `
          <div class="step-row ${s.status}">
            <span class="step-node">${icon}</span>
            <div class="step-body">
              <div class="step-title">${escapeHtml(s.label)}</div>
              <div class="step-detail">${escapeHtml(s.detail)}</div>
            </div>
            ${s.elapsedMs !== undefined ? `<span class="step-time mono">${formatMs(s.elapsedMs)}</span>` : ""}
          </div>
        `;
      })
      .join("");

    const doneCount = this.liveSteps.filter((s) => s.status === "done" || s.status === "warning").length;
    const hasError = this.liveSteps.some((s) => s.status === "error");
    const hasWarning = this.liveSteps.some((s) => s.status === "warning");
    const isRunning = this.liveSteps.some((s) => s.status === "running");
    const totalCount = this.liveSteps.length;
    const allDone = totalCount > 0 && doneCount === totalCount;
    const timedSteps = this.liveSteps.filter((s) => s.elapsedMs !== undefined);
    const totalMs = timedSteps.reduce((acc, s) => acc + (s.elapsedMs ?? 0), 0);
    const isCollapsed = this.liveProgressCollapsed;

    const statusWord = hasError
      ? "Error"
      : isRunning
        ? "Analyzing"
        : allDone && hasWarning
          ? "Completed (Warning)"
          : allDone
            ? "Completed"
            : "Progress";
    const dotCls = hasError
      ? "error"
      : isRunning
        ? "running"
        : hasWarning
          ? "warning"
          : allDone
            ? "done"
            : "";

    return `
      <section class="progress-card${isCollapsed ? " is-collapsed" : ""}">
        <button
          type="button"
          class="card-header-toggle"
          id="btn-toggle-live-progress"
          aria-expanded="${!isCollapsed}"
          aria-controls="live-steps-list"
          title="${isCollapsed ? "Expand Live Progress" : "Collapse Live Progress"}"
        >
          <span class="progress-summary-left">
            <span class="progress-status-dot ${dotCls}"></span>
            <span class="progress-summary-text">${statusWord} · <span class="mono">${doneCount}/${totalCount}</span>${timedSteps.length > 0 ? ` · <span class="mono">${formatMs(totalMs)}</span>` : ""}</span>
          </span>
          <span class="card-header-right">
            <span class="collapse-chevron">${ICONS.chevronDown}</span>
          </span>
        </button>
        ${isCollapsed ? "" : `<div class="steps-timeline" id="live-steps-list">${rows}</div>`}
      </section>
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

    const ticketEmail =
      this.activeTicket?.customerEmail || this.analysis?.extractedCustomerEmail || "";
    const imageCount = this.activeTicket?.images?.length ?? 0;
    const priorTicketCount = this.activeTicket?.previousTickets?.length ?? 0;
    const confidencePct =
      this.analysis !== null ? Math.round(this.analysis.confidence * 100) : null;
    const orderTotal = order
      ? this.formatOrderTotal(order.totalPrice, order.currencyCode)
      : "";

    const fulfillmentUpper = (order?.fulfillmentStatus || "UNFULFILLED").replace(/_/g, " ").toUpperCase();
    const financialUpper = (order?.financialStatus || "UNKNOWN").replace(/_/g, " ").toUpperCase();
    const fulfillmentCls =
      fulfillmentUpper === "FULFILLED"
        ? "ok"
        : /PARTIAL|PROGRESS/.test(fulfillmentUpper)
          ? "info"
          : "warn";
    const financialCls =
      financialUpper === "PAID"
        ? "ok"
        : /REFUNDED|VOIDED/.test(financialUpper) && !/PARTIAL/.test(financialUpper)
          ? "danger"
          : /PARTIAL|PENDING|AUTHORIZED/.test(financialUpper)
            ? "warn"
            : "";

    return `
      <section class="card card-command">
        <div class="card-header">
          <span class="section-label">${ICONS.ticket}<span>Active Ticket</span></span>
          <span class="pill mono ${this.activeTicketId ? "pill-ticket-id" : "pill-muted"}">${this.activeTicketId ? `#${escapeHtml(this.activeTicketId)}` : "No Ticket Open"}</span>
        </div>
        ${
          this.activeTicket?.subject
            ? `<div class="ticket-subject">${escapeHtml(this.activeTicket.subject)}</div>`
            : `<div class="ticket-empty">Open a Zendesk ticket to inspect Shopify orders, stock levels, and generate a tailored reply.</div>`
        }
        ${
          ticketEmail || imageCount > 0 || priorTicketCount > 0
            ? `<div class="meta-badges">
                ${
                  ticketEmail
                    ? `<span class="meta-badge" title="${escapeHtml(ticketEmail)}">${ICONS.user}<span>${escapeHtml(ticketEmail)}</span></span>`
                    : ""
                }
                ${
                  priorTicketCount > 0
                    ? `<span class="meta-badge meta-badge-accent" title="Previous Zendesk tickets included as AI context">${ICONS.fileText}<span>${priorTicketCount} prior ${priorTicketCount === 1 ? "ticket" : "tickets"}</span></span>`
                    : ""
                }
                ${
                  imageCount > 0
                    ? `<span class="meta-badge meta-badge-accent">${ICONS.image}<span>${imageCount} ${imageCount === 1 ? "image" : "images"}</span></span>`
                    : ""
                }
              </div>`
            : ""
        }
        <div class="instruction-box">
          <div class="instruction-header">
            <label class="instruction-label" for="agent-instruction">Instruction for AI <span class="field-hint">(optional)</span></label>
            ${
              this.customInstruction.trim()
                ? `<button type="button" class="instruction-clear-btn" id="btn-clear-instruction" title="Clear instruction">Clear</button>`
                : ""
            }
          </div>
          <textarea
            id="agent-instruction"
            class="instruction-input"
            rows="2"
            placeholder="e.g. Offer 15% store credit, confirm replacement shipped, or keep reply extra short..."
          >${escapeHtml(this.customInstruction)}</textarea>
        </div>
        <button class="btn ${this.analysis ? "btn-secondary" : "btn-primary"}" id="btn-analyze" ${this.loading ? "disabled" : ""}>
          ${this.loading ? ICONS.loader : ICONS.sparkles}
          <span>${this.loading ? "Analyzing..." : this.analysis ? "Re-Analyze Ticket" : "Analyze Ticket & Check Shopify"}</span>
        </button>
      </section>

      ${this.renderLiveSteps()}

      ${this.renderBanner()}

      ${
        this.analysis
          ? `
        <section class="card card-triage decision-${escapeHtml(this.analysis.decision)}">
          <div class="card-header">
            <span class="section-label">${ICONS.sparkles}<span>AI Triage</span></span>
            <div class="header-badges">
              <span class="pill ${escapeHtml(this.analysis.decision)}">${decisionIcon}<span>${decisionLabel}</span></span>
              ${confidencePct !== null ? `<span class="pill pill-confidence mono">${confidencePct}%</span>` : ""}
            </div>
          </div>
          <div class="triage-summary">${escapeHtml(this.analysis.summary)}</div>
          ${
            this.analysis.issue
              ? `<div class="issue-inline">
                  <div class="issue-inline-top">
                    <div class="issue-inline-left">
                      <span class="issue-inline-label">${ICONS.alertTriangle}<span>Issue</span></span>
                      <span class="category-tag">${escapeHtml(this.analysis.issue.category)}</span>
                    </div>
                    <span class="pill priority-${escapeHtml(this.analysis.issue.priority.toLowerCase())}">${escapeHtml(this.analysis.issue.priority)} Priority</span>
                  </div>
                  <div class="issue-reason">${escapeHtml(this.analysis.issue.reason)}</div>
                </div>`
              : ""
          }
          ${
            this.analysis.notionTrackerUrl || this.analysis.notionAnalysisUrl
              ? `<div class="link-chips">
                  ${
                    this.analysis.notionTrackerUrl
                      ? `<a class="link-chip" href="${escapeHtml(this.analysis.notionTrackerUrl)}" target="_blank">${ICONS.fileText}<span>Notion Tracker</span>${ICONS.externalLink}</a>`
                      : ""
                  }
                  ${
                    this.analysis.notionAnalysisUrl
                      ? `<a class="link-chip" href="${escapeHtml(this.analysis.notionAnalysisUrl)}" target="_blank">${ICONS.fileText}<span>Analysis Log</span>${ICONS.externalLink}</a>`
                      : ""
                  }
                </div>`
              : ""
          }
        </section>

        <section class="card card-hero">
          <div class="card-header">
            <span class="hero-title">${ICONS.clipboard}<span>Draft Reply</span></span>
            <div class="composer-header-right">
              <span class="draft-counter mono" id="draft-counter">${escapeHtml(formatDraftCount(this.analysis.suggestedReply))}</span>
              <button type="button" class="copy-btn${this.copiedDraft ? " copied" : ""}" id="btn-copy-draft" title="Copy draft to clipboard">
                ${this.copiedDraft ? ICONS.check : ICONS.copy}
                <span>${this.copiedDraft ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
          <textarea id="draft-reply" class="hero-textarea">${escapeHtml(this.analysis.suggestedReply)}</textarea>
          ${
            this.defaultZendeskCc
              ? this.renderSwitchRow(
                  "chk-include-cc",
                  this.includeCc,
                  `Add Zendesk CC: <strong class="mono">${escapeHtml(this.defaultZendeskCc)}</strong>`,
                )
              : ""
          }
          <div class="row">
            <button class="btn btn-primary" id="btn-insert">${ICONS.send}<span>Insert Draft</span></button>
            <button class="btn btn-success" id="btn-resolved" ${this.loading ? "disabled" : ""}>${ICONS.checkCircle}<span>Mark Resolved</span></button>
          </div>
          <div class="action-divider"></div>
          <button class="btn btn-danger-outline" id="btn-warehouse" ${this.loading ? "disabled" : ""}>
            ${ICONS.truck}
            <span>Knock Warehouse & Log to Notion</span>
          </button>
        </section>

        ${this.renderTriageTodosCard()}

        <section class="card card-inspector">
          <div class="card-header">
            <span class="section-label">${ICONS.package}<span>Shopify Order</span></span>
            ${
              order
                ? `<div class="header-badges">
                    <span class="pill mono">${escapeHtml(order.name)}</span>
                    ${orderTotal ? `<span class="pill pill-price mono">${escapeHtml(orderTotal)}</span>` : ""}
                  </div>`
                : ""
            }
          </div>
          ${
            order
              ? `
            <div class="order-status-bar">
              <div class="status-pills">
                <span class="status-tag ${fulfillmentCls}">${escapeHtml(fulfillmentUpper)}</span>
                <span class="status-tag ${financialCls}">${escapeHtml(financialUpper)}</span>
              </div>
              ${
                order.adminUrl
                  ? `<a class="link-chip" href="${escapeHtml(order.adminUrl)}" target="_blank"><span>Shopify Admin</span>${ICONS.externalLink}</a>`
                  : ""
              }
            </div>
            <div class="order-customer">
              <div class="order-customer-name">${escapeHtml(order.customerName || "Customer")}</div>
              <div class="order-customer-sub">${escapeHtml(order.email || "No email")}${order.shippingSummary ? ` · ${escapeHtml(order.shippingSummary)}` : ""}</div>
            </div>
            <div class="line-items">
              ${order.lineItems
                .map((i, idx) => {
                  const stock = i.stock;
                  const avail = stock?.available ?? null;
                  const stockCls =
                    avail === null
                      ? "neutral"
                      : avail > 3
                        ? "ok"
                        : avail > 0
                          ? "warn"
                          : "danger";
                  const stockLabel =
                    avail === null
                      ? `${stock?.locationName || "CLWCA-Ecom"}: N/A`
                      : avail > 0
                        ? `${stock?.locationName || "CLWCA-Ecom"}: ${avail} in stock`
                        : `${stock?.locationName || "CLWCA-Ecom"}: Out of stock (0)`;
                  const channelBadge =
                    stock?.onlineStorePublished === true
                      ? `<span class="channel-badge ok">Online Store</span>`
                      : stock?.onlineStorePublished === false
                        ? `<span class="channel-badge muted">Not on Online Store</span>`
                        : "";
                  const onHandText =
                    typeof stock?.onHand === "number"
                      ? `On hand: ${stock.onHand}`
                      : "";
                  const variantsHtml =
                    stock?.variantStocks && stock.variantStocks.length > 0
                      ? `<div class="variant-stock-strip">
                          ${stock.variantStocks
                            .map((v) => {
                              const vCls = v.available > 0 ? "in" : "out";
                              const isOrdered =
                                (v.sku && i.sku && v.sku === i.sku) ||
                                (i.variantTitle && v.title === i.variantTitle);
                              return `<span class="variant-stock-chip ${vCls}${isOrdered ? " active" : ""}" title="${escapeHtml(v.sku || v.title)}">${escapeHtml(v.title)}: <strong class="mono">${v.available}</strong></span>`;
                            })
                            .join("")}
                        </div>`
                      : "";

                  return `
                <div class="line-item-row">
                  <div class="line-item-main">
                    <div class="line-item-left">
                      <span class="qty-badge mono">${i.quantity}&times;</span>
                      <div class="line-item-info">
                        <span class="line-item-title">${escapeHtml(i.title)}</span>
                        ${i.variantTitle ? `<span class="line-item-variant">${escapeHtml(i.variantTitle)}</span>` : ""}
                      </div>
                    </div>
                    ${i.sku ? `<span class="sku-tag mono">${escapeHtml(i.sku)}</span>` : ""}
                  </div>
                  ${
                    stock
                      ? `<details class="stock-collapse" data-stock-idx="${idx}"${this.openStockIndexes.has(idx) ? " open" : ""}>
                          <summary class="stock-collapse-summary">
                            <span class="stock-summary-left">
                              <span class="stock-collapse-title">Stock</span>
                              <span class="stock-pill ${stockCls}">${escapeHtml(stockLabel)}</span>
                            </span>
                            <span class="collapse-chevron">${ICONS.chevronDown}</span>
                          </summary>
                          <div class="stock-collapse-body">
                            <div class="stock-meta-row">
                              ${channelBadge}
                              ${onHandText ? `<span class="meta-badge mono">${escapeHtml(onHandText)}</span>` : ""}
                            </div>
                            ${variantsHtml}
                          </div>
                        </details>`
                      : ""
                  }
                </div>
              `;
                })
                .join("")}
            </div>
            ${
              order.stockNotice
                ? `<details class="stock-collapse">
                    <summary class="stock-collapse-summary">
                      <span class="stock-summary-left">
                        <span class="stock-collapse-title">Stock</span>
                        <span class="stock-pill warn">Scope required</span>
                      </span>
                      <span class="collapse-chevron">${ICONS.chevronDown}</span>
                    </summary>
                    <div class="stock-collapse-body">
                      <div class="stock-notice">${escapeHtml(order.stockNotice)}</div>
                    </div>
                  </details>`
                : ""
            }
          `
              : this.analysis.shopifyError
                ? (() => {
                    const shopSlug = this.health?.shopifyStore
                      ? this.health.shopifyStore.replace(/\.myshopify\.com$/i, "")
                      : "01462a";
                    const title = this.analysis.shopifyError.reauthRequired
                      ? "Shopify Session Expired"
                      : "Shopify Lookup Unavailable";
                    const detail = sanitizeErrorText(this.analysis.shopifyError.message);
                    return `
                      <div class="shopify-warning-box">
                        <div class="shopify-warning-head">
                          <span class="shopify-warning-icon">${ICONS.alertTriangle}</span>
                          <span class="shopify-warning-title">${escapeHtml(title)}</span>
                          ${this.analysis.shopifyError.code ? `<span class="status-tag warn mono">${escapeHtml(this.analysis.shopifyError.code.replace(/^SHOPIFY_/, ""))}</span>` : ""}
                        </div>
                        <div class="shopify-warning-detail">${escapeHtml(detail)}</div>
                        <div class="link-chips">
                          ${
                            this.analysis.shopifyError.reauthRequired
                              ? `<a class="link-chip link-chip-primary" href="${escapeHtml(this.getShopifyInstallUrl())}" target="_blank" rel="noopener noreferrer">${ICONS.refresh}<span>Reconnect Shopify</span>${ICONS.externalLink}</a>`
                              : ""
                          }
                          <a class="link-chip" href="https://admin.shopify.com/store/${escapeHtml(shopSlug)}/orders" target="_blank">${ICONS.package}<span>Check in Shopify Admin</span>${ICONS.externalLink}</a>
                        </div>
                      </div>
                    `;
                  })()
                : `<div class="muted" style="font-size:12px;">No matching Shopify order found (Order: <span class="mono">${escapeHtml(this.analysis.extractedOrderNumber || "none")}</span>, Email: ${escapeHtml(this.analysis.extractedCustomerEmail || "none")})</div>`
          }
        </section>

        ${order ? this.renderDeliveryCard(order) : ""}

        ${this.renderDraftEmailCard()}
      `
          : ""
      }
    `;
  }

  private renderOpsView(): string {
    const m = this.metrics;
    return `
      ${this.renderBanner()}
      <section class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.calendar}<span>Today's Activity</span></span>
          <span class="pill mono ${m ? "" : "pill-muted"}">${escapeHtml(m?.date ?? "Offline")}</span>
        </div>
        <div class="metrics-grid">
          <div class="metric-box accent-blue">
            <span class="metric-title">${ICONS.ticket}<span>Tickets</span></span>
            <span class="metric-val tabular">${m ? m.ticketsAnalyzed : "—"}</span>
          </div>
          <div class="metric-box accent-emerald">
            <span class="metric-title">${ICONS.checkCircle}<span>Resolved</span></span>
            <span class="metric-val tabular">${m ? m.autoDraftedResolved : "—"}</span>
          </div>
          <div class="metric-box accent-rose">
            <span class="metric-title">${ICONS.truck}<span>Warehouse</span></span>
            <span class="metric-val tabular">${m ? m.warehouseKnocked : "—"}</span>
          </div>
          <div class="metric-box accent-amber">
            <span class="metric-title">${ICONS.listTodo}<span>Todos</span></span>
            <span class="metric-val tabular">${m ? m.todosCreated : "—"}</span>
          </div>
        </div>
        <div class="metrics-summary-strip">
          <div class="summary-stat">
            <span class="summary-stat-label">Emails Scanned</span>
            <span class="summary-stat-val tabular">${m ? m.emailsScanned : "—"}</span>
          </div>
          <div class="summary-stat">
            <span class="summary-stat-label">Issues Logged</span>
            <span class="summary-stat-val tabular">${m ? m.issuesLogged : "—"}</span>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.mail}<span>Email & Notion Sync</span></span>
        </div>
        <div class="action-block">
          <div class="action-desc">Scan unread inbox messages and create prioritized Notion todos.</div>
          <button class="btn btn-primary" id="btn-sync-todos" ${this.loading ? "disabled" : ""}>
            ${ICONS.mail}
            <span>Sync Unread Emails to Notion Todos</span>
          </button>
        </div>
        <div class="action-divider"></div>
        <div class="action-block">
          <div class="action-desc">Push today's support metrics and issue totals to your Notion daily log.</div>
          <button class="btn btn-secondary" id="btn-sync-daily" ${this.loading ? "disabled" : ""}>
            ${ICONS.calendar}
            <span>Save Today's Record to Notion</span>
          </button>
        </div>
      </section>

      <a class="sheet-link-card" href="${FOLLOWUP_SHEET_URL}" target="_blank">
        <div class="sheet-link-left">
          <span class="sheet-icon-badge">${ICONS.sheet}</span>
          <div class="sheet-link-text">
            <span class="sheet-link-title">Retrurn - Followup Sheet</span>
            <span class="sheet-link-sub">Open integrated Google Sheets tracker</span>
          </div>
        </div>
        <span class="sheet-link-ext">${ICONS.externalLink}</span>
      </a>
    `;
  }

  private renderSettingsView(): string {
    const h = this.health;
    const wh = h?.warehouseContacts;
    const shopSlug = h?.shopifyStore
      ? h.shopifyStore.replace(/\.myshopify\.com$/i, "")
      : "01462a";

    const warehouseRows: Array<{ label: string; note?: string; emails: string }> = wh
      ? [
          {
            label: "CA Order Status",
            note: "Check Axiom & Anjelina first",
            emails: wh.orderStatusPrimary.join(", "),
          },
          {
            label: "NJ Warehouse",
            note: `CC: ${wh.njWarehouseCc.join(", ")} · Check Axiom & Anjelina first`,
            emails: wh.njWarehouseTo.join(", "),
          },
          {
            label: "Returns & Confirmation",
            emails: wh.returnsTo.join(", "),
          },
          {
            label: "Leadership Escalation",
            note: "Manager & CEO",
            emails: `${wh.warehouseManager}, ${wh.ceo}`,
          },
          {
            label: "Mandatory CC (All)",
            emails: wh.mandatoryCc.join(", "),
          },
        ]
      : [];

    return `
      ${this.renderBanner()}
      <section class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.settings}<span>Connection & Backend</span></span>
          <span class="status-tag ${h?.ok ? "ok" : "danger"}">${h?.ok ? "Connected" : "Offline"}</span>
        </div>
        <label class="field-label">
          <span>Backend URL</span>
          <input id="cfg-url" class="mono" type="text" value="${escapeHtml(this.backendUrl)}" />
        </label>
        <label class="field-label">
          <span>API Secret <span class="field-hint">(optional)</span></span>
          <div class="input-with-addon">
            <input id="cfg-secret" type="${this.showApiSecret ? "text" : "password"}" value="${escapeHtml(this.apiSecret)}" placeholder="Leave blank if unset" />
            <button type="button" class="input-addon-btn" id="btn-toggle-secret" aria-label="${this.showApiSecret ? "Hide API secret" : "Show API secret"}" title="${this.showApiSecret ? "Hide secret" : "Show secret"}">
              ${this.showApiSecret ? ICONS.eyeOff : ICONS.eye}
            </button>
          </div>
        </label>
        <label class="field-label">
          <span>Default Zendesk CC</span>
          <input id="cfg-cc" type="email" value="${escapeHtml(this.defaultZendeskCc)}" placeholder="mrosenberg@hawkeandco.com" />
        </label>
        <div class="row">
          <button type="button" class="btn btn-secondary" id="btn-test-conn" ${this.loading ? "disabled" : ""}>
            ${ICONS.activity}
            <span>Test</span>
          </button>
          <button type="button" class="btn btn-primary" id="btn-save" ${this.loading ? "disabled" : ""}>
            ${ICONS.save}
            <span>Save Settings</span>
          </button>
        </div>
        ${
          h?.ok
            ? `<div class="settings-kv-grid">
                <div class="settings-kv">
                  <span class="delivery-label">Store</span>
                  <span class="settings-kv-val mono">${escapeHtml(h.shopifyStore || "Not set")}</span>
                </div>
                <div class="settings-kv">
                  <span class="delivery-label">Stock Location</span>
                  <span class="settings-kv-val mono">${escapeHtml(h.stockLocation || "CLWCA-Ecom")}</span>
                </div>
                <div class="settings-kv">
                  <span class="delivery-label">Email Provider</span>
                  <span class="settings-kv-val mono">${escapeHtml(formatEmailProvider(h.emailProvider))}</span>
                </div>
                <div class="settings-kv">
                  <span class="delivery-label">Sender Name</span>
                  <span class="settings-kv-val">${escapeHtml(h.agentName || "Md. Rokon Uzzaman")}</span>
                </div>
              </div>`
            : ""
        }
      </section>

      <section class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.sliders}<span>Appearance & Preferences</span></span>
        </div>
        <div class="segmented-control" role="radiogroup" aria-label="Theme">
          <button type="button" class="seg-btn${this.theme === "light" ? " active" : ""}" data-theme-choice="light" role="radio" aria-checked="${this.theme === "light"}">
            ${ICONS.sun}<span>Light</span>
          </button>
          <button type="button" class="seg-btn${this.theme === "dark" ? " active" : ""}" data-theme-choice="dark" role="radio" aria-checked="${this.theme === "dark"}">
            ${ICONS.moon}<span>Dark</span>
          </button>
        </div>
        <div class="pref-list">
          ${this.renderSwitchRow("cfg-include-cc", this.includeCc, "Auto-include Zendesk CC when inserting drafts")}
          ${this.renderSwitchRow("cfg-exp-live", this.expandLiveProgressDefault, "Expand Live Progress by default")}
          ${this.renderSwitchRow("cfg-exp-delivery", this.expandDeliveryDefault, "Expand Delivery Information by default")}
          ${this.renderSwitchRow("cfg-exp-draft", this.expandDraftEmailDefault, "Expand Draft Email card by default")}
        </div>
      </section>

      ${
        warehouseRows.length > 0
          ? `<section class="card">
              <div class="card-header">
                <span class="section-label">${ICONS.truck}<span>Warehouse Routing Directory</span></span>
                <span class="pill pill-muted">Click to copy</span>
              </div>
              <div class="wh-list">
                ${warehouseRows
                  .map((r) => {
                    const isCopied = this.copiedWarehouseLabel === r.label;
                    return `
                  <button type="button" class="wh-row${isCopied ? " copied" : ""}" data-copy-emails="${escapeHtml(r.emails)}" data-copy-label="${escapeHtml(r.label)}" title="Copy ${escapeHtml(r.emails)}">
                    <div class="wh-row-top">
                      <span class="wh-row-title">${escapeHtml(r.label)}</span>
                      <span class="wh-copy-badge">${isCopied ? `${ICONS.check}<span>Copied</span>` : ICONS.copy}</span>
                    </div>
                    <div class="wh-row-emails mono">${escapeHtml(r.emails)}</div>
                    ${r.note ? `<div class="wh-row-note">${escapeHtml(r.note)}</div>` : ""}
                  </button>
                `;
                  })
                  .join("")}
              </div>
            </section>`
          : ""
      }

      <section class="card">
        <div class="card-header">
          <span class="section-label">${ICONS.externalLink}<span>Quick Links & Diagnostics</span></span>
        </div>
        <div class="link-chips">
          <a class="link-chip" href="https://www.notion.so/427b6b40183381e19a51f9fcdffae90d" target="_blank">${ICONS.fileText}<span>Notion HQ</span>${ICONS.externalLink}</a>
          <a class="link-chip" href="${FOLLOWUP_SHEET_URL}" target="_blank">${ICONS.sheet}<span>Retrurn - Followup</span>${ICONS.externalLink}</a>
          <a class="link-chip" href="https://mail.google.com/mail/u/0/#drafts" target="_blank">${ICONS.mail}<span>Gmail Drafts</span>${ICONS.externalLink}</a>
          <a class="link-chip" href="https://admin.shopify.com/store/${escapeHtml(shopSlug)}" target="_blank">${ICONS.package}<span>Shopify Admin</span>${ICONS.externalLink}</a>
          <a class="link-chip" href="${escapeHtml(this.getShopifyInstallUrl())}" target="_blank" rel="noopener noreferrer">${ICONS.refresh}<span>Reconnect Shopify</span>${ICONS.externalLink}</a>
          <button type="button" class="link-chip" id="btn-settings-axiom">${ICONS.terminal}<span>Axiom ERP</span></button>
        </div>
        <div class="action-divider"></div>
        <div class="row">
          <button type="button" class="btn btn-secondary" id="btn-clear-cache" ${this.loading ? "disabled" : ""}>
            ${ICONS.refresh}
            <span>Clear Cache</span>
          </button>
          <button type="button" class="btn btn-secondary" id="btn-capture-dom" ${this.loading ? "disabled" : ""}>
            ${ICONS.clipboard}
            <span>Capture DOM</span>
          </button>
        </div>
      </section>

      <section class="card card-inspector">
        <div class="card-header">
          <span class="section-label">${ICONS.terminal}<span>Extension Logs</span></span>
          <span class="pill ${(Array.isArray(this.extensionLogs) ? this.extensionLogs : []).some((l) => l.level === "error") ? "priority-high" : "pill-muted"} mono">${(Array.isArray(this.extensionLogs) ? this.extensionLogs : []).length}</span>
        </div>
        <div class="log-actions-row">
          <button type="button" class="copy-btn" id="btn-refresh-logs">${ICONS.refresh}<span>Refresh</span></button>
          <button type="button" class="copy-btn" id="btn-copy-logs">${ICONS.copy}<span>Copy</span></button>
          <button type="button" class="copy-btn" id="btn-clear-logs">${ICONS.close}<span>Clear</span></button>
        </div>
        ${
          this.extensionLogs.length > 0
            ? `<div class="ext-logs-list">
                ${this.extensionLogs
                  .slice(0, 30)
                  .map(
                    (l) => `
                  <div class="ext-log-row level-${escapeHtml(l.level)}">
                    <div class="ext-log-meta">
                      <span class="ext-log-level mono">${escapeHtml(l.level.toUpperCase())}</span>
                      <span class="ext-log-src mono">${escapeHtml(l.source)}</span>
                      <span class="ext-log-time mono">${escapeHtml(l.timestamp.replace("T", " ").slice(0, 19))}</span>
                    </div>
                    <div class="ext-log-msg">${escapeHtml(l.message)}</div>
                    ${l.detail ? `<div class="ext-log-detail mono">${escapeHtml(l.detail)}</div>` : ""}
                  </div>
                `,
                  )
                  .join("")}
              </div>`
            : `<div class="ticket-empty">No extension errors recorded.</div>`
        }
      </section>
    `;
  }

  private getHealthSummary(): {
    readyCount: number;
    dots: boolean[];
    isExpanded: boolean;
  } {
    if (!this.health) {
      return {
        readyCount: 0,
        dots: [false, false, false, false],
        isExpanded: this.healthExpanded ?? true,
      };
    }
    const dots = [
      this.health.nvidiaConfigured,
      this.health.shopifyConfigured,
      this.health.notionConfigured,
      this.health.emailConfigured,
    ];
    const readyCount = dots.filter(Boolean).length;
    const autoExpand = readyCount < 4;
    return {
      readyCount,
      dots,
      isExpanded: this.healthExpanded ?? autoExpand,
    };
  }

  private renderStatusPill(readyCount: number, dots: boolean[], isExpanded: boolean): string {
    const stateCls = !this.health
      ? "offline"
      : readyCount === 4
        ? "ok"
        : "partial";
    const label = !this.health ? "Offline" : `${readyCount}/4`;
    const ledHtml = dots
      .map((ok) => `<span class="led-dot ${ok ? "ok" : "miss"}"></span>`)
      .join("");
    return `
      <button
        type="button"
        class="status-pill ${stateCls}${isExpanded ? " is-expanded" : ""}"
        id="btn-toggle-health"
        aria-expanded="${isExpanded}"
        title="Toggle integration status details"
      >
        <span class="led-group">${ledHtml}</span>
        <span class="mono">${label}</span>
        <span class="status-pill-chevron">${ICONS.chevronDown}</span>
      </button>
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

    const { readyCount, dots, isExpanded } = this.getHealthSummary();

    this.root.innerHTML = `
      <header class="topbar">
        <div class="brand-row">
          <div class="brand">
            <span class="brand-emblem">${ICONS.brandMark}</span>
            <span class="brand-title">ExpressSupports</span>
          </div>
          <div class="brand-actions">
            ${this.renderStatusPill(readyCount, dots, isExpanded)}
            <button
              type="button"
              class="icon-btn"
              id="btn-toggle-theme"
              title="Switch to ${this.theme === "light" ? "Dark" : "Light"} mode"
              aria-label="Switch to ${this.theme === "light" ? "Dark" : "Light"} mode"
            >
              ${this.theme === "light" ? ICONS.moon : ICONS.sun}
            </button>
            <button
              type="button"
              class="icon-btn"
              id="btn-refresh"
              title="Refresh status and ticket"
              aria-label="Refresh status and ticket"
            >
              ${ICONS.refresh}
            </button>
          </div>
        </div>

        ${
          isExpanded
            ? `<div class="health-drawer">
                ${
                  this.health
                    ? `<div class="health-grid">
                        ${this.renderHealthChip("AI", this.health.nvidiaConfigured)}
                        ${this.renderHealthChip("Shopify", this.health.shopifyConfigured)}
                        ${this.renderHealthChip("Notion", this.health.notionConfigured)}
                        ${this.renderHealthChip(formatEmailProvider(this.health.emailProvider), this.health.emailConfigured)}
                      </div>`
                    : `<div class="health-offline">${ICONS.xCircle}<span>Backend offline (${escapeHtml(this.healthError || "Check server")})</span></div>`
                }
              </div>`
            : ""
        }

        <nav class="tabs" role="tablist">
          <button class="tab-btn ${this.activeView === "ticket" ? "active" : ""}" data-tab="ticket" role="tab" aria-selected="${this.activeView === "ticket"}">
            ${ICONS.ticket}<span>Ticket</span>
          </button>
          <button class="tab-btn ${this.activeView === "ops" ? "active" : ""}" data-tab="ops" role="tab" aria-selected="${this.activeView === "ops"}">
            ${ICONS.listTodo}<span>Daily & Mail</span>
          </button>
          <button class="tab-btn ${this.activeView === "settings" ? "active" : ""}" data-tab="settings" role="tab" aria-selected="${this.activeView === "settings"}">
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
        this.syncDraftFromDom();
        this.syncSettingsFromDom();
        this.activeView = btn.dataset.tab as ActiveTabView;
        this.render();
      });
    });

    document.getElementById("btn-toggle-health")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.syncSettingsFromDom();
      this.healthExpanded = !isExpanded;
      this.render();
    });

    document.getElementById("btn-toggle-theme")?.addEventListener("click", () => {
      void this.setTheme(this.theme === "light" ? "dark" : "light");
    });

    this.root
      .querySelectorAll<HTMLButtonElement>("[data-theme-choice]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const choice = btn.dataset.themeChoice === "dark" ? "dark" : "light";
          void this.setTheme(choice);
        });
      });

    document.getElementById("btn-toggle-secret")?.addEventListener("click", () => {
      this.syncSettingsFromDom();
      this.showApiSecret = !this.showApiSecret;
      this.render();
    });

    document.getElementById("btn-refresh")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.syncSettingsFromDom();
      void Promise.all([this.refreshHealthAndMetrics(), this.refreshActiveTicket()]);
    });
    document.getElementById("btn-dismiss-banner")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.banner = null;
      void this.persistTabStates();
      this.render();
    });
    document.getElementById("btn-toggle-live-progress")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.liveProgressCollapsed = !this.liveProgressCollapsed;
      void this.persistTabStates();
      this.render();
    });
    document.getElementById("btn-toggle-delivery")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.deliveryCollapsed = !this.deliveryCollapsed;
      void this.persistTabStates();
      this.render();
    });
    document.getElementById("btn-toggle-draft-email")?.addEventListener("click", () => {
      this.syncDraftFromDom();
      this.draftEmailCollapsed = !this.draftEmailCollapsed;
      void this.persistTabStates();
      this.render();
    });
    document.getElementById("btn-copy-email-draft")?.addEventListener("click", () => void this.handleCopyEmailDraft());
    document.getElementById("btn-save-email-draft")?.addEventListener("click", () => void this.handleSaveEmailDraft());
    document.getElementById("draft-email-to")?.addEventListener("input", () => this.syncDraftFromDom());
    document.getElementById("draft-email-cc")?.addEventListener("input", () => this.syncDraftFromDom());
    document.getElementById("draft-email-subject")?.addEventListener("input", () => this.syncDraftFromDom());
    document.getElementById("draft-email-body")?.addEventListener("input", () => this.syncDraftFromDom());
    this.root
      .querySelectorAll<HTMLDetailsElement>("details.stock-collapse[data-stock-idx]")
      .forEach((detailsEl) => {
        detailsEl.addEventListener("toggle", () => {
          const idx = Number(detailsEl.dataset.stockIdx);
          if (Number.isNaN(idx)) return;
          if (detailsEl.open) this.openStockIndexes.add(idx);
          else this.openStockIndexes.delete(idx);
        });
      });
    document.getElementById("agent-instruction")?.addEventListener("input", (e) => {
      const value = (e.target as HTMLTextAreaElement).value;
      const hadText = Boolean(this.customInstruction.trim());
      const hasText = Boolean(value.trim());
      this.customInstruction = value;
      void this.persistTabStates();
      if (hadText !== hasText) {
        this.render();
        const el = document.getElementById("agent-instruction") as HTMLTextAreaElement | null;
        if (el) {
          el.focus();
          el.setSelectionRange(value.length, value.length);
        }
      }
    });
    document.getElementById("btn-clear-instruction")?.addEventListener("click", () => {
      this.customInstruction = "";
      void this.persistTabStates();
      this.render();
    });
    document.getElementById("btn-analyze")?.addEventListener("click", () => void this.handleAnalyze());
    document.getElementById("btn-copy-draft")?.addEventListener("click", () => void this.handleCopyDraft());
    document.getElementById("btn-insert")?.addEventListener("click", () => void this.handleInsertDraft());
    document.getElementById("chk-include-cc")?.addEventListener("change", (e) => {
      this.includeCc = (e.target as HTMLInputElement).checked;
    });
    document.getElementById("draft-reply")?.addEventListener("input", (e) => {
      const value = (e.target as HTMLTextAreaElement).value;
      const counterEl = document.getElementById("draft-counter");
      if (counterEl) {
        counterEl.textContent = formatDraftCount(value);
      }
      if (this.analysis) {
        this.analysis.suggestedReply = value;
        void this.persistTabStates();
      }
    });
    document.getElementById("btn-resolved")?.addEventListener("click", () => void this.handleExecute("mark_resolved"));
    document.getElementById("btn-warehouse")?.addEventListener("click", () => void this.handleExecute("knock_warehouse"));
    document.getElementById("btn-sync-todos")?.addEventListener("click", () => void this.handleSyncEmailTodos());
    document.getElementById("btn-sync-daily")?.addEventListener("click", () => void this.handleSyncDailyRecord());
    document.getElementById("btn-save")?.addEventListener("click", () => void this.handleSaveSettings());
    document.getElementById("btn-test-conn")?.addEventListener("click", () => void this.handleTestConnection());
    document.getElementById("btn-clear-cache")?.addEventListener("click", () => void this.handleClearCache());
    document.getElementById("btn-settings-axiom")?.addEventListener("click", () => void this.handleOpenAxiomErp());
    document.getElementById("btn-capture-dom")?.addEventListener("click", () => void this.handleCaptureDom());
    document.getElementById("btn-refresh-logs")?.addEventListener("click", () => {
      void this.refreshExtensionLogs().then(() => this.render());
    });
    document.getElementById("btn-copy-logs")?.addEventListener("click", () => void this.handleCopyLogs());
    document.getElementById("btn-clear-logs")?.addEventListener("click", () => void this.handleClearLogs());
    this.root
      .querySelectorAll<HTMLButtonElement>("[data-copy-emails]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const emails = btn.dataset.copyEmails || "";
          const label = btn.dataset.copyLabel || "Emails";
          if (!emails) return;
          void navigator.clipboard.writeText(emails).catch(() => undefined);
          this.copiedWarehouseLabel = label;
          if (this.whCopyResetTimer !== null) {
            window.clearTimeout(this.whCopyResetTimer);
          }
          this.whCopyResetTimer = window.setTimeout(() => {
            this.copiedWarehouseLabel = null;
            this.whCopyResetTimer = null;
            if (this.activeView === "settings") {
              this.syncSettingsFromDom();
              this.render();
            }
          }, 1800);
          this.syncSettingsFromDom();
          this.render();
        });
      });
    window.scrollTo(0, prevScrollY);
  }
}

void new SidebarController().init();
