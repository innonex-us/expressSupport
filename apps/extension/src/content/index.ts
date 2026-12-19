import {
  captureZendeskDomSnapshot,
  extractZendeskTicket,
  getTicketIdFromUrl,
  insertReplyIntoZendesk,
} from "./zendeskDom.js";

const LAUNCHER_ID = "express-supports-sidebar-launcher";

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "EXTRACT_TICKET") {
    void extractZendeskTicket({ includeHistory: Boolean(message.includeHistory) })
      .then((ticket) => {
        sendResponse({
          ticketId: getTicketIdFromUrl(),
          ticket,
        });
      })
      .catch(() => {
        sendResponse({
          ticketId: getTicketIdFromUrl(),
          ticket: null,
        });
      });
    return true;
  }

  if (message?.type === "CAPTURE_DOM_SNAPSHOT") {
    sendResponse(captureZendeskDomSnapshot());
    return true;
  }

  if (message?.type === "INSERT_DRAFT") {
    void insertReplyIntoZendesk(String(message.replyText || ""))
      .then((result) => sendResponse(result))
      .catch((err) =>
        sendResponse({
          inserted: false,
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
    return true;
  }

  return false;
});

function mountSidebarLauncher() {
  if (document.getElementById(LAUNCHER_ID)) return;

  const host = document.createElement("div");
  host.id = LAUNCHER_ID;
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host {
        position: fixed;
        right: 0;
        top: 50%;
        transform: translateY(-50%);
        z-index: 999998;
      }
      button {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 44px;
        background: #0f172a;
        color: #60a5fa;
        border: 1px solid #334155;
        border-right: none;
        border-radius: 10px 0 0 10px;
        cursor: pointer;
        box-shadow: -4px 4px 16px rgba(0, 0, 0, 0.3);
        transition: width 0.15s ease, background 0.15s ease;
      }
      button:hover {
        width: 40px;
        background: #1e293b;
        color: #93c5fd;
      }
    </style>
    <button id="open-sidebar-btn" title="Open ExpressSupports AI Sidebar" aria-label="Open ExpressSupports AI Sidebar">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect width="18" height="18" x="3" y="3" rx="2"/>
        <path d="M15 3v18"/>
        <path d="m10 15-3-3 3-3"/>
      </svg>
    </button>
  `;

function safeRuntimeSend(message: unknown): boolean {
  try {
    if (!chrome.runtime?.id) return false;
    const maybePromise = chrome.runtime.sendMessage(message) as
      | Promise<unknown>
      | undefined;
    if (maybePromise && typeof maybePromise.catch === "function") {
      maybePromise.catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

  shadow.getElementById("open-sidebar-btn")?.addEventListener("click", () => {
    safeRuntimeSend({ type: "OPEN_SIDE_PANEL" });
  });

  document.body.appendChild(host);

  let lastTicketId = getTicketIdFromUrl();
  let timer: number | undefined;
  const syncVisibility = () => {
    try {
      if (!chrome.runtime?.id) {
        if (timer !== undefined) window.clearInterval(timer);
        return;
      }
    } catch {
      if (timer !== undefined) window.clearInterval(timer);
      return;
    }
    const ticketId = getTicketIdFromUrl();
    host.style.display = ticketId ? "block" : "none";
    if (ticketId !== lastTicketId) {
      lastTicketId = ticketId;
      if (!safeRuntimeSend({ type: "TICKET_URL_CHANGED", ticketId })) {
        if (timer !== undefined) window.clearInterval(timer);
      }
    }
  };

  syncVisibility();
  timer = window.setInterval(syncVisibility, 1000);
}

mountSidebarLauncher();
