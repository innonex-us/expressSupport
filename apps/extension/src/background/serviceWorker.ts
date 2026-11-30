const DEFAULT_BACKEND_URL = "http://127.0.0.1:4000";

interface ExtensionSettings {
  backendUrl: string;
  apiSecret: string;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    ?.setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => undefined);
});

chrome.sidePanel
  ?.setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => undefined);

async function getSettings(): Promise<ExtensionSettings> {
  const data = await chrome.storage.sync.get({
    backendUrl: DEFAULT_BACKEND_URL,
    apiSecret: "",
  });
  return {
    backendUrl: String(data.backendUrl || DEFAULT_BACKEND_URL).replace(/\/+$/, ""),
    apiSecret: String(data.apiSecret || ""),
  };
}

async function callBackend(
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<unknown> {
  const settings = await getSettings();
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (settings.apiSecret) {
    headers["x-api-secret"] = settings.apiSecret;
  }

  const res = await fetch(`${settings.backendUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    const errMsg =
      typeof json === "object" && json !== null && "error" in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }

  return json;
}

async function queryActiveTab(): Promise<chrome.tabs.Tab> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id) {
    throw new Error("No active browser tab found.");
  }
  return tab;
}

async function sendToActiveTab<T>(message: unknown): Promise<T> {
  const tab = await queryActiveTab();
  if (!tab.id) {
    throw new Error("Active tab has no ID.");
  }
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tab.id!, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(
          new Error(
            "Open a Zendesk ticket page (*.zendesk.com/agent/tickets/...) and refresh once if needed.",
          ),
        );
        return;
      }
      resolve(response as T);
    });
  });
}

type RuntimeMessage =
  | { type: "ANALYZE_TICKET"; payload: unknown }
  | { type: "EXECUTE_ACTION"; payload: unknown }
  | { type: "SYNC_EMAIL_TODOS" }
  | { type: "SYNC_DAILY_RECORD" }
  | { type: "GET_TODAY_METRICS" }
  | { type: "HEALTH_CHECK" }
  | { type: "GET_ACTIVE_TICKET" }
  | { type: "INSERT_DRAFT_ACTIVE_TAB"; replyText: string }
  | { type: "CAPTURE_ZENDESK_DOM" }
  | { type: "OPEN_SIDE_PANEL" };

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse) => {
    const handle = async () => {
      switch (message.type) {
        case "ANALYZE_TICKET":
          return callBackend("/api/tickets/analyze", "POST", message.payload);
        case "EXECUTE_ACTION":
          return callBackend("/api/tickets/execute", "POST", message.payload);
        case "SYNC_EMAIL_TODOS":
          return callBackend("/api/emails/sync-todos", "POST", {});
        case "SYNC_DAILY_RECORD":
          return callBackend("/api/records/daily", "POST", {});
        case "GET_TODAY_METRICS":
          return callBackend("/api/records/today", "GET");
        case "HEALTH_CHECK":
          return callBackend("/health", "GET");
        case "GET_ACTIVE_TICKET":
          return sendToActiveTab({ type: "EXTRACT_TICKET" });
        case "INSERT_DRAFT_ACTIVE_TAB":
          return sendToActiveTab({
            type: "INSERT_DRAFT",
            replyText: message.replyText,
          });
        case "CAPTURE_ZENDESK_DOM": {
          const snapshot = await sendToActiveTab({
            type: "CAPTURE_DOM_SNAPSHOT",
          });
          return callBackend("/api/debug/zendesk-dom", "POST", snapshot);
        }
        case "OPEN_SIDE_PANEL":
          if (sender.tab?.windowId !== undefined) {
            await chrome.sidePanel.open({ windowId: sender.tab.windowId });
          }
          return { opened: true };
      }
    };

    handle()
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );

    return true;
  },
);
