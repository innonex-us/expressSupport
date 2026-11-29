import type { ZendeskMessage, ZendeskTicketPayload } from "@express-supports/shared";

export function getTicketIdFromUrl(href = window.location.href): string | null {
  const match = href.match(/\/agent\/tickets\/(\d+)/i);
  return match ? match[1] : null;
}

function queryFirstText(selectors: string[]): string {
  for (const selector of selectors) {
    const el = document.querySelector<HTMLElement | HTMLInputElement>(selector);
    if (!el) continue;
    const text =
      "value" in el && typeof el.value === "string" && el.value
        ? el.value
        : el.innerText || el.textContent || "";
    const trimmed = text.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function findCustomerEmail(): string | undefined {
  const direct = queryFirstText([
    '[data-test-id="requester-email"]',
    '[data-test-id="user-profile-email"]',
    '.requester_info a[href^="mailto:"]',
    'a[href^="mailto:"]',
  ]);
  if (direct.includes("@")) {
    return direct.replace(/^mailto:/i, "").trim();
  }

  const headerText = document.body.innerText.slice(0, 6000);
  const match = headerText.match(
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  );
  return match ? match[0] : undefined;
}

function extractMessages(): ZendeskMessage[] {
  const commentNodes = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-test-id="omni-log-comment-item"], [data-test-id="ticket-audit-comment"], .zd-comment, .comment',
    ),
  );

  const messages: ZendeskMessage[] = [];
  for (const node of commentNodes) {
    const body = (node.innerText || "").trim();
    if (!body) continue;
    const author =
      node
        .querySelector<HTMLElement>(
          '[data-test-id="omni-log-item-sender"], .actor_name, .author',
        )
        ?.innerText?.trim() || "Unknown";

    const isAgent =
      node.getAttribute("data-is-agent") === "true" ||
      node.className.toLowerCase().includes("agent");

    messages.push({
      author,
      role: isAgent ? "agent" : "customer",
      body: body.slice(0, 3000),
    });
  }

  if (messages.length > 0) {
    return messages.slice(-10);
  }

  const workspace =
    document.querySelector<HTMLElement>(
      '[data-test-id="ticket-pane"], main, [role="main"]',
    ) ?? document.body;

  return [
    {
      author: "Ticket Thread",
      role: "unknown",
      body: (workspace.innerText || "").trim().slice(0, 5000),
    },
  ];
}

export function extractZendeskTicket(): ZendeskTicketPayload | null {
  const ticketId = getTicketIdFromUrl();
  if (!ticketId) return null;

  const subject = queryFirstText([
    'input[data-test-id="ticket-pane-subject"]',
    '[data-test-id="ticket-pane-subject"]',
    'input[aria-label="Subject"]',
    "h1",
  ]);

  const customerName = queryFirstText([
    '[data-test-id="requester-name"]',
    '[data-test-id="ticket-pane-requester"] button',
  ]);

  const customerEmail = findCustomerEmail();
  const messages = extractMessages();
  const combined = `${subject} ${messages.map((m) => m.body).join(" ")}`;
  const orderMatch = combined.match(/#([0-9]{4,8})\b/);

  return {
    ticketId,
    subject: subject || `Zendesk Ticket #${ticketId}`,
    customerEmail,
    customerName: customerName || undefined,
    orderNumberHint: orderMatch ? `#${orderMatch[1]}` : undefined,
    messages,
    ticketUrl: window.location.href,
  };
}

export function insertReplyIntoZendesk(replyText: string): boolean {
  const editorSelectors = [
    '[data-test-id="omnichannel-composer"] [contenteditable="true"]',
    '.ck-editor__editable[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'textarea[data-test-id="omnichannel-composer-textarea"]',
    "textarea",
  ];

  for (const selector of editorSelectors) {
    const el = document.querySelector<HTMLElement | HTMLTextAreaElement>(selector);
    if (!el) continue;

    el.focus();
    if (el instanceof HTMLTextAreaElement) {
      el.value = replyText;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    if (el.isContentEditable) {
      el.innerText = replyText;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: replyText }));
      return true;
    }
  }

  return false;
}
