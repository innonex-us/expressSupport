const DEFAULT_BACKEND_URL = "https://express-supports-api.blockforgetech-c34.workers.dev";
const EXT_LOGS_STORAGE_KEY = "es_extension_logs_v1";
const MAX_EXTENSION_LOGS = 100;

export interface ExtensionLogEntry {
  id: string;
  timestamp: string;
  level: "error" | "warn" | "info";
  source: "serviceWorker" | "content" | "sidebar";
  message: string;
  detail?: string;
}

async function appendExtensionLog(entry: Omit<ExtensionLogEntry, "id" | "timestamp">): Promise<void> {
  try {
    const data = await chrome.storage.local.get(EXT_LOGS_STORAGE_KEY);
    const existing = Array.isArray(data?.[EXT_LOGS_STORAGE_KEY])
      ? (data[EXT_LOGS_STORAGE_KEY] as ExtensionLogEntry[])
      : [];
    const next: ExtensionLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level: entry.level,
      source: entry.source,
      message: String(entry.message || "Unknown error").slice(0, 500),
      ...(entry.detail ? { detail: String(entry.detail).slice(0, 800) } : {}),
    };
    const updated = [next, ...existing].slice(0, MAX_EXTENSION_LOGS);
    await chrome.storage.local.set({ [EXT_LOGS_STORAGE_KEY]: updated });
  } catch {
    // ignore storage errors while logging
  }
}

async function getExtensionLogs(): Promise<ExtensionLogEntry[]> {
  try {
    const data = await chrome.storage.local.get(EXT_LOGS_STORAGE_KEY);
    return Array.isArray(data?.[EXT_LOGS_STORAGE_KEY])
      ? (data[EXT_LOGS_STORAGE_KEY] as ExtensionLogEntry[])
      : [];
  } catch {
    return [];
  }
}

async function clearExtensionLogs(): Promise<void> {
  try {
    await chrome.storage.local.remove(EXT_LOGS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

self.addEventListener("error", (event) => {
  void appendExtensionLog({
    level: "error",
    source: "serviceWorker",
    message: event.message || "Uncaught service worker error",
    detail: event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined,
  });
});

self.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  void appendExtensionLog({
    level: "error",
    source: "serviceWorker",
    message: reason instanceof Error ? reason.message : String(reason || "Unhandled promise rejection"),
    detail: reason instanceof Error ? reason.stack : undefined,
  });
});

function isAllowedImageHost(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl);
    return (
      hostname.endsWith(".zendesk.com") ||
      hostname.endsWith(".zdusercontent.com") ||
      hostname.endsWith(".zendesk-attachments.com") ||
      hostname.endsWith(".amazonaws.com") ||
      hostname === "cdn.shopify.com"
    );
  } catch {
    return false;
  }
}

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

function isZendeskUrl(url?: string): boolean {
  return Boolean(url && /^https:\/\/[^/]+\.zendesk\.com\//i.test(url));
}

async function sendToActiveTab<T>(message: unknown): Promise<T> {
  const tab = await queryActiveTab();
  if (!tab.id || !isZendeskUrl(tab.url)) {
    return {
      tabId: tab.id ?? null,
      url: tab.url ?? null,
      isZendesk: false,
      ticketId: null,
      ticket: null,
    } as T;
  }

  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tab.id!, message, (response) => {
      if (chrome.runtime.lastError) {
        reject(
          new Error(
            "Zendesk tab not ready yet — refresh the Zendesk tab once after reloading the extension.",
          ),
        );
        return;
      }
      resolve({
        ...(typeof response === "object" && response !== null ? response : {}),
        tabId: tab.id,
        url: tab.url ?? null,
        isZendesk: true,
      } as T);
    });
  });
}

/**
 * Runs directly inside Zendesk's MAIN page world so CKEditor 5, ProseMirror,
 * ClipboardEvent paste, and React native input setters work natively.
 */
async function mainWorldInsertDraftAndCc(
  replyText: string,
  ccEmail: string,
): Promise<{
  isZendesk: boolean;
  inserted: boolean;
  ccAdded: boolean;
  ccStatus: string;
  method?: string;
  reason?: string;
}> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const isVisible = (el: Element | null): el is HTMLElement => {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const ticketMatch = window.location.href.match(/\/agent\/tickets\/(\d+)/i);
  const ticketId = ticketMatch ? ticketMatch[1] : null;
  const workspaceCandidates = [
    ...(ticketId
      ? Array.from(document.querySelectorAll(`[data-ticket-id="${ticketId}"]`))
      : []),
    ...Array.from(document.querySelectorAll('[data-test-id="ticket-pane"]')),
    ...Array.from(document.querySelectorAll('[data-test-id="workspace"]')),
    ...Array.from(document.querySelectorAll('main, [role="main"]')),
  ];
  const root =
    (workspaceCandidates.find(isVisible) as HTMLElement | undefined) ??
    document.body;

  const findEditor = (): HTMLElement | HTMLTextAreaElement | null => {
    const selectors = [
      '[data-test-id="omnichannel-composer"] [contenteditable="true"]',
      '[data-test-id="omni-composer"] [contenteditable="true"]',
      '[data-test-id*="composer"] [contenteditable="true"]',
      '.ck-editor__editable[contenteditable="true"]',
      '.ProseMirror[contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
      'textarea[data-test-id="omnichannel-composer-textarea"]',
      'textarea[data-test-id*="composer"]',
      'textarea[aria-label*="reply" i]',
    ];
    for (const scope of [root, document.body]) {
      for (const sel of selectors) {
        const hit = Array.from(scope.querySelectorAll(sel)).find(
          (el) => !el.closest("#express-supports-sidebar-launcher") && isVisible(el),
        );
        if (hit) return hit as HTMLElement | HTMLTextAreaElement;
      }
      const broad = Array.from(
        scope.querySelectorAll<HTMLElement>('[contenteditable="true"]'),
      ).find((el) => {
        if (el.closest("#express-supports-sidebar-launcher") || !isVisible(el)) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.height >= 40 && rect.width >= 150;
      });
      if (broad) return broad;
    }
    return null;
  };

  let editor = findEditor();
  if (!editor) {
    const triggerSelectors = [
      '[data-test-id="omni-composer-reply-button"]',
      '[data-test-id="omnichannel-composer-trigger"]',
      'button[aria-label*="Public reply" i]',
    ];
    for (const sel of triggerSelectors) {
      const btn = root.querySelector<HTMLElement>(sel);
      if (btn && isVisible(btn)) {
        btn.click();
        await sleep(250);
        editor = findEditor();
        break;
      }
    }
  }

  let inserted = false;
  let method = "";
  let reason = "";

  if (!editor) {
    reason = "No visible Zendesk reply editor found.";
  } else if (editor instanceof HTMLTextAreaElement) {
    editor.focus();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    if (setter) setter.call(editor, replyText);
    else editor.value = replyText;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    editor.dispatchEvent(new Event("change", { bubbles: true }));
    inserted = true;
    method = "textarea";
  } else {
    editor.scrollIntoView({ block: "nearest" });
    editor.focus();

    const escapeHtml = (s: string) =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    const htmlBody = replyText
      .split(/\n{2,}/)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
      .join("");

    // 1) Try native CKEditor 5 instance (Zendesk Agent Workspace)
    const anyEditor = editor as unknown as {
      ckeditorInstance?: {
        setData?: (d: string) => void;
        getData?: () => string;
        model?: {
          change: (cb: (writer: unknown) => void) => void;
          insertContent: (content: unknown, sel?: unknown) => void;
          document: { selection: unknown };
        };
        data?: {
          processor: { toView: (html: string) => unknown };
          toModel: (view: unknown) => unknown;
        };
      };
    };
    const ckParent = editor.closest(".ck-editor") as unknown as {
      ckeditorInstance?: typeof anyEditor.ckeditorInstance;
    } | null;
    const ck = anyEditor.ckeditorInstance ?? ckParent?.ckeditorInstance;

    if (ck) {
      try {
        if (ck.model && ck.data) {
          ck.model.change(() => {
            const viewFrag = ck.data!.processor.toView(htmlBody);
            const modelFrag = ck.data!.toModel(viewFrag);
            ck.model!.insertContent(modelFrag, ck.model!.document.selection);
          });
          inserted = true;
          method = "ckeditor-model";
        } else if (typeof ck.setData === "function") {
          const existing = ck.getData?.() ?? "";
          ck.setData(existing ? `${htmlBody}${existing}` : htmlBody);
          inserted = true;
          method = "ckeditor-setData";
        }
      } catch {
        // fall through to paste/execCommand
      }
    }

    // 2) Try MAIN-world ClipboardEvent("paste") (ProseMirror / CKEditor / Slate listen to this!)
    if (!inserted) {
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", replyText);
        dt.setData("text/html", htmlBody);
        const pasteEv = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        const beforeText = editor.innerText.trim();
        editor.dispatchEvent(pasteEv);
        await sleep(60);
        if (
          editor.innerText.trim().length > beforeText.length ||
          editor.innerText.includes(replyText.slice(0, 20))
        ) {
          inserted = true;
          method = "clipboard-paste";
        }
      } catch {
        // fall through
      }
    }

    // 3) Try document.execCommand("insertHTML") then ("insertText")
    if (!inserted) {
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(editor);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        const okHtml = document.execCommand("insertHTML", false, htmlBody);
        if (okHtml && editor.innerText.includes(replyText.slice(0, 20))) {
          inserted = true;
          method = "execCommand-html";
        } else {
          const ok = document.execCommand("insertText", false, replyText);
          if (ok && editor.innerText.includes(replyText.slice(0, 20))) {
            inserted = true;
            method = "execCommand";
          }
        }
      } catch {
        // fall through
      }
    }

    // 4) Last-resort paragraph DOM write + beforeinput/input
    if (!inserted) {
      editor.innerHTML = htmlBody + (editor.innerHTML || "");
      editor.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: replyText,
        }),
      );
      editor.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: replyText,
        }),
      );
      inserted = editor.innerText.includes(replyText.slice(0, 20));
      method = inserted ? "dom-fallback" : "";
      if (!inserted) reason = "Editor did not accept inserted text.";
    }
  }

  // Handle optional CC insertion
  let ccAdded = false;
  let ccStatus = "skipped";
  const targetCc = ccEmail.trim();

  if (targetCc) {
    const existingCcMatch = Array.from(
      root.querySelectorAll(
        '[data-test-id*="cc"], [data-test-id*="collaborator"], [aria-label*="CC" i]',
      ),
    ).some((el) =>
      (el.textContent || "").toLowerCase().includes(targetCc.toLowerCase()),
    );

    if (existingCcMatch) {
      ccAdded = true;
      ccStatus = `CC ${targetCc} already present`;
    } else {
      const findCcInput = (): HTMLInputElement | null => {
        const ccInputSelectors = [
          'input[data-test-id*="cc"]',
          '[data-test-id*="cc"] input',
          '[data-test-id*="collaborator"] input',
          'input[aria-label*="CC" i]',
          'input[placeholder*="CC" i]',
        ];
        for (const scope of [root, document.body]) {
          for (const sel of ccInputSelectors) {
            const hit = Array.from(scope.querySelectorAll<HTMLInputElement>(sel)).find(
              isVisible,
            );
            if (hit) return hit;
          }
        }
        return null;
      };

      let ccInput = findCcInput();
      if (!ccInput) {
        const ccBtnSelectors = [
          '[data-test-id="omni-composer-cc-button"]',
          '[data-test-id*="cc-button"]',
          'button[aria-label*="CC" i]',
        ];
        let ccBtn: HTMLElement | null = null;
        for (const sel of ccBtnSelectors) {
          const hit = Array.from(root.querySelectorAll<HTMLElement>(sel)).find(isVisible);
          if (hit) {
            ccBtn = hit;
            break;
          }
        }
        if (!ccBtn) {
          ccBtn =
            Array.from(root.querySelectorAll<HTMLElement>("button")).find(
              (b) => isVisible(b) && /^cc$/i.test((b.innerText || "").trim()),
            ) ?? null;
        }
        if (ccBtn) {
          ccBtn.click();
          await sleep(250);
          ccInput = findCcInput();
        }
      }

      if (!ccInput) {
        ccStatus = "CC input field not found in Zendesk";
      } else {
        ccInput.focus();
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        if (setter) setter.call(ccInput, targetCc);
        else ccInput.value = targetCc;
        ccInput.dispatchEvent(new Event("input", { bubbles: true }));
        ccInput.dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(300);

        const option = Array.from(
          document.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"]'),
        ).find(
          (el) =>
            isVisible(el) &&
            (el.innerText || "").toLowerCase().includes(targetCc.toLowerCase()),
        );

        if (option) {
          option.click();
          ccAdded = true;
          ccStatus = `Added CC ${targetCc}`;
        } else {
          ccInput.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              bubbles: true,
            }),
          );
          ccInput.dispatchEvent(
            new KeyboardEvent("keyup", {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              bubbles: true,
            }),
          );
          ccAdded = true;
          ccStatus = `Added CC ${targetCc}`;
        }
      }
    }
  }

  return { isZendesk: true, inserted, ccAdded, ccStatus, method, reason };
}

async function insertDraftInMainWorld(replyText: string, ccEmail: string) {
  const tab = await queryActiveTab();
  if (!tab.id || !isZendeskUrl(tab.url)) {
    return {
      isZendesk: false,
      inserted: false,
      ccAdded: false,
      ccStatus: "skipped",
      reason: "Switch to your Zendesk ticket tab first.",
    };
  }

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: mainWorldInsertDraftAndCc,
    args: [replyText, ccEmail],
  });

  return (
    results[0]?.result ?? {
      isZendesk: true,
      inserted: false,
      ccAdded: false,
      ccStatus: "skipped",
      reason: "Script did not return a result.",
    }
  );
}

type RuntimeMessage =
  | { type: "ANALYZE_TICKET"; payload: unknown }
  | { type: "EXECUTE_ACTION"; payload: unknown }
  | { type: "CREATE_EMAIL_DRAFT"; payload: unknown }
  | { type: "SYNC_EMAIL_TODOS" }
  | { type: "SYNC_DAILY_RECORD" }
  | { type: "GET_TODAY_METRICS" }
  | { type: "HEALTH_CHECK" }
  | { type: "GET_ACTIVE_TICKET"; includeHistory?: boolean }
  | { type: "INSERT_DRAFT_ACTIVE_TAB"; replyText: string; ccEmail?: string }
  | { type: "CAPTURE_ZENDESK_DOM" }
  | { type: "FETCH_IMAGE_DATA_URL"; url: string }
  | { type: "OPEN_SIDE_PANEL" }
  | { type: "LOG_EXTENSION_EVENT"; level?: "error" | "warn" | "info"; source?: "serviceWorker" | "content" | "sidebar"; message: string; detail?: string }
  | { type: "GET_EXTENSION_LOGS" }
  | { type: "CLEAR_EXTENSION_LOGS" }
  | { type: "TICKET_URL_CHANGED"; ticketId: string | null };

chrome.runtime.onMessage.addListener(
  (message: RuntimeMessage, sender, sendResponse) => {
    if (!message?.type || message.type === "TICKET_URL_CHANGED") {
      return false;
    }

    const handle = async () => {
      switch (message.type) {
        case "ANALYZE_TICKET":
          return callBackend("/api/tickets/analyze", "POST", message.payload);
        case "EXECUTE_ACTION":
          return callBackend("/api/tickets/execute", "POST", message.payload);
        case "CREATE_EMAIL_DRAFT":
          return callBackend("/api/emails/draft", "POST", message.payload);
        case "SYNC_EMAIL_TODOS":
          return callBackend("/api/emails/sync-todos", "POST", {});
        case "SYNC_DAILY_RECORD":
          return callBackend("/api/records/daily", "POST", {});
        case "GET_TODAY_METRICS":
          return callBackend("/api/records/today", "GET");
        case "HEALTH_CHECK":
          return callBackend("/health", "GET");
        case "GET_ACTIVE_TICKET":
          return sendToActiveTab({
            type: "EXTRACT_TICKET",
            includeHistory: Boolean(message.includeHistory),
          });
        case "INSERT_DRAFT_ACTIVE_TAB":
          return insertDraftInMainWorld(
            message.replyText,
            message.ccEmail ?? "",
          );
        case "CAPTURE_ZENDESK_DOM": {
          const snapshot = await sendToActiveTab({
            type: "CAPTURE_DOM_SNAPSHOT",
          });
          return callBackend("/api/debug/zendesk-dom", "POST", snapshot);
        }
        case "FETCH_IMAGE_DATA_URL": {
          if (!isAllowedImageHost(message.url)) {
            return { dataUrl: null, skipped: true };
          }
          const includeCreds = (() => {
            try {
              const { hostname } = new URL(message.url);
              return (
                hostname.endsWith(".zendesk.com") ||
                hostname.endsWith(".zdusercontent.com") ||
                hostname.endsWith(".zendesk-attachments.com")
              );
            } catch {
              return false;
            }
          })();
          try {
            const res = await fetch(message.url, {
              credentials: includeCreds ? "include" : "omit",
            });
            if (!res.ok) {
              void appendExtensionLog({
                level: "warn",
                source: "serviceWorker",
                message: `Skipped image fetch (${res.status})`,
                detail: message.url,
              });
              return { dataUrl: null, skipped: true };
            }
            const buf = await res.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let binary = "";
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
              binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            const mime = res.headers.get("content-type") || "image/jpeg";
            return { dataUrl: `data:${mime};base64,${btoa(binary)}` };
          } catch (err) {
            void appendExtensionLog({
              level: "warn",
              source: "serviceWorker",
              message: `Image fetch failed: ${err instanceof Error ? err.message : String(err)}`,
              detail: message.url,
            });
            return { dataUrl: null, skipped: true };
          }
        }
        case "LOG_EXTENSION_EVENT":
          await appendExtensionLog({
            level: message.level ?? "error",
            source: message.source ?? "sidebar",
            message: message.message,
            detail: message.detail,
          });
          return { logged: true };
        case "GET_EXTENSION_LOGS":
          return getExtensionLogs();
        case "CLEAR_EXTENSION_LOGS":
          await clearExtensionLogs();
          return { cleared: true };
        case "OPEN_SIDE_PANEL":
          if (sender.tab?.windowId !== undefined) {
            await chrome.sidePanel.open({ windowId: sender.tab.windowId });
          }
          return { opened: true };
      }
    };

    handle()
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (message.type !== "HEALTH_CHECK") {
          void appendExtensionLog({
            level: "error",
            source: "serviceWorker",
            message: `${message.type}: ${msg}`,
          });
        }
        sendResponse({
          ok: false,
          error: msg,
        });
      });

    return true;
  },
);

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "analyze-stream") return;

  let disconnected = false;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    disconnected = true;
  });

  const safePost = (data: unknown) => {
    if (disconnected) return;
    try {
      port.postMessage(data);
    } catch {
      disconnected = true;
    }
  };

  port.onMessage.addListener(async (msg: { type?: string; payload?: unknown }) => {
    if (msg?.type !== "START_ANALYZE") return;

    try {
      const settings = await getSettings();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (settings.apiSecret) {
        headers["x-api-secret"] = settings.apiSecret;
      }

      const res = await fetch(`${settings.backendUrl}/api/tickets/analyze-stream`, {
        method: "POST",
        headers,
        body: JSON.stringify(msg.payload),
      });

      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => "");
        const errMsg = text || `HTTP ${res.status}`;
        void appendExtensionLog({
          level: "error",
          source: "serviceWorker",
          message: `analyze-stream failed: ${errMsg}`,
        });
        safePost({
          type: "error",
          error: errMsg,
        });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!disconnected) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            safePost(JSON.parse(trimmed));
          } catch {
            // ignore partial JSON line
          }
        }
      }

      if (!disconnected && buffer.trim()) {
        try {
          safePost(JSON.parse(buffer.trim()));
        } catch {
          // ignore trailing malformed line
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      void appendExtensionLog({
        level: "error",
        source: "serviceWorker",
        message: `analyze-stream exception: ${errMsg}`,
      });
      safePost({
        type: "error",
        error: errMsg,
      });
    }
  });
});
