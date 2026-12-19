import type {
  PreviousTicketContext,
  SideConversationContext,
  ZendeskMessage,
  ZendeskTicketPayload,
} from "@express-supports/shared";

const INTERNAL_EMAIL_DOMAINS = new Set([
  "hawkeandco.com",
  "zeecoapparel.com",
  "zeecoapparelcorp.zendesk.com",
  "zendesk.com",
  "clwgroupinc.com",
]);

export function getTicketIdFromUrl(href = window.location.href): string | null {
  const match = href.match(/\/agent\/tickets\/(\d+)/i);
  return match ? match[1] : null;
}

function isVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.closest('[aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getActiveWorkspaceRoot(ticketId: string): HTMLElement {
  const candidates = [
    ...Array.from(document.querySelectorAll(`[data-ticket-id="${ticketId}"]`)),
    ...Array.from(document.querySelectorAll('[data-test-id="ticket-pane"]')),
    ...Array.from(document.querySelectorAll('[data-test-id="workspace"]')),
    ...Array.from(document.querySelectorAll('main, [role="main"]')),
  ];

  for (const el of candidates) {
    if (isVisible(el)) {
      return el;
    }
  }
  return document.body;
}

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function getSearchScopes(root: HTMLElement): ParentNode[] {
  const scopes: ParentNode[] = [root];
  const workspace = root.closest<HTMLElement>(
    '[data-test-id="workspace"], [data-test-id="ticket-workspace"], main, [role="main"]',
  );
  if (workspace && !scopes.includes(workspace)) {
    scopes.push(workspace);
  }
  scopes.push(document);
  return scopes;
}

function queryVisibleText(root: ParentNode, selectors: string[]): string {
  for (const selector of selectors) {
    const matches = Array.from(root.querySelectorAll(selector));
    for (const el of matches) {
      if (!isVisible(el)) continue;
      const text =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el.value
          : el.innerText || el.textContent || "";
      const trimmed = text.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

function queryVisibleTextAcross(scopes: ParentNode[], selectors: string[]): string {
  for (const scope of scopes) {
    const found = queryVisibleText(scope, selectors);
    if (found) return found;
  }
  return "";
}

function isLikelyCustomerEmail(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return Boolean(domain && !INTERNAL_EMAIL_DOMAINS.has(domain));
}

function extractCandidateEmails(el: HTMLElement): string[] {
  const rawSources = [
    el.getAttribute("title") || "",
    el.getAttribute("href")?.replace(/^mailto:/i, "") || "",
    el.getAttribute("aria-label") || "",
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
      ? el.value
      : el.innerText || el.textContent || "",
    el.closest<HTMLElement>('[title*="@"]')?.getAttribute("title") || "",
  ];

  const found: string[] = [];
  for (const raw of rawSources) {
    const matches = raw.match(EMAIL_PATTERN);
    if (!matches) continue;
    for (const match of matches) {
      if (!found.includes(match)) found.push(match);
    }
  }
  return found;
}

function findCustomerEmail(root: HTMLElement): string | undefined {
  const scopes = getSearchScopes(root);
  const selectors = [
    '[data-test-id="email-value-test-id"]',
    '[data-test-id="customer-context-email"]',
    '[data-test-id="essentials-email"]',
    '[data-test-id="requester-email"]',
    '[data-test-id="user-profile-email"]',
    '[data-test-id="omni-requester-email"]',
    '[data-test-id*="customer-context"] [title*="@"]',
    '[data-test-id*="essentials"] [title*="@"]',
    'a[href^="mailto:"]',
  ];

  for (const scope of scopes) {
    for (const selector of selectors) {
      const matches = Array.from(scope.querySelectorAll<HTMLElement>(selector));
      for (const el of matches) {
        if (!isVisible(el)) continue;
        const emails = extractCandidateEmails(el);
        const customer = emails.find(isLikelyCustomerEmail);
        if (customer) return customer;
      }
    }
  }

  for (const scope of scopes) {
    const text =
      scope instanceof HTMLElement ? scope.innerText : document.body?.innerText || "";
    const allEmails = text.match(EMAIL_PATTERN);
    if (allEmails) {
      const customer = allEmails.find(isLikelyCustomerEmail);
      if (customer) return customer;
    }
  }

  const fallback = (root.innerText || "").match(EMAIL_PATTERN);
  return fallback?.[0];
}

function extractSidebarFields(root: HTMLElement): string {
  const lines: string[] = [];
  const fieldContainers = Array.from(
    root.querySelectorAll(
      '[data-test-id^="ticket-field"], [data-garden-id="forms.field"]',
    ),
  );

  for (const field of fieldContainers) {
    if (!isVisible(field)) continue;
    const label =
      field
        .querySelector<HTMLElement>("label, [data-garden-id='forms.input_label']")
        ?.innerText?.trim() ?? "";
    const input = field.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      "input, textarea, select",
    );
    const val = input?.value?.trim() || field.innerText?.replace(label, "").trim() || "";
    if (label && val) {
      lines.push(`${label}: ${val.slice(0, 120)}`);
    }
  }

  return lines.slice(0, 20).join("\n");
}

function extractMessages(root: HTMLElement): ZendeskMessage[] {
  const commentNodes = Array.from(
    root.querySelectorAll(
      [
        '[data-test-id="omni-log-comment-item"]',
        '[data-test-id="omni-log-item"]',
        '[data-test-id="ticket-audit-comment"]',
        '[data-test-id="conversation-message"]',
        ".zd-comment",
        ".comment",
      ].join(", "),
    ),
  ).filter(isVisible);

  const messages: ZendeskMessage[] = [];
  for (const node of commentNodes) {
    const body = (node.innerText || "").trim();
    if (!body) continue;
    const author =
      node
        .querySelector<HTMLElement>(
          '[data-test-id="omni-log-item-sender"], [data-test-id="comment-author"], .actor_name, .author',
        )
        ?.innerText?.trim() || "Unknown";

    const testId = (node.getAttribute("data-test-id") || "").toLowerCase();
    const cls = (node.className || "").toLowerCase();
    const isAgent =
      node.getAttribute("data-is-agent") === "true" ||
      cls.includes("agent") ||
      testId.includes("agent");

    const isInternal =
      node.getAttribute("data-is-public") === "false" ||
      cls.includes("internal") ||
      testId.includes("internal");

    messages.push({
      author,
      role: isAgent ? "agent" : "customer",
      body: body.slice(0, 3500),
      ...(isInternal ? { isInternal: true } : {}),
    });
  }

  const sidebarSummary = extractSidebarFields(root);
  if (messages.length > 0) {
    if (sidebarSummary) {
      messages.unshift({
        author: "Zendesk Ticket Fields",
        role: "unknown",
        body: sidebarSummary,
      });
    }
    return messages.slice(-40);
  }

  return [
    {
      author: "Zendesk Workspace",
      role: "unknown",
      body: [sidebarSummary, (root.innerText || "").trim()]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 8000),
    },
  ];
}

function extractInteractionHistoryDom(root: HTMLElement): string[] {
  const scopes = getSearchScopes(root);
  const selectors = [
    '[data-test-id*="interaction-history"] li',
    '[data-test-id*="interaction-history"] [role="listitem"]',
    '[data-test-id*="interaction"] [data-test-id*="event"]',
    '[data-test-id*="customer-context"] [data-test-id*="ticket"]',
    '[data-test-id*="past-ticket"]',
    '[data-test-id*="user-tickets"] li',
  ];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const scope of scopes) {
    for (const sel of selectors) {
      for (const el of Array.from(scope.querySelectorAll<HTMLElement>(sel))) {
        if (!isVisible(el)) continue;
        const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length < 4 || seen.has(txt)) continue;
        seen.add(txt);
        notes.push(txt.slice(0, 300));
        if (notes.length >= 20) return notes;
      }
    }
  }
  return notes;
}

interface ZdUser {
  id: number;
  name?: string;
  email?: string;
  role?: string;
}

interface ZdAttachment {
  content_url?: string;
  mapped_content_url?: string;
  content_type?: string;
  file_name?: string;
}

interface ZdComment {
  id: number;
  author_id?: number;
  public?: boolean;
  plain_body?: string;
  body?: string;
  created_at?: string;
  attachments?: ZdAttachment[];
}

interface ZdTicket {
  id: number;
  subject?: string;
  raw_subject?: string;
  description?: string;
  status?: string;
  tags?: string[];
  requester_id?: number;
  created_at?: string;
  updated_at?: string;
  followup_ids?: number[];
  via?: {
    channel?: string;
    source?: {
      rel?: string | null;
      from?: {
        ticket_id?: number;
        id?: number;
        address?: string;
        name?: string;
      };
    };
  };
}

interface ZdSideConvSummary {
  id?: string;
  subject?: string;
  state?: string;
  participants?: Array<{ name?: string; email?: string }>;
}

interface ZdSideConvEvent {
  actor?: { name?: string; email?: string };
  message?: { body?: string; preview_text?: string };
  created_at?: string;
}

interface NetTapRecord {
  kind:
    | "ticket"
    | "comments"
    | "lotus_conversations"
    | "audits"
    | "side_conversations"
    | "side_conversation_events"
    | "user_tickets"
    | "user_events"
    | "graphql";
  url: string;
  ticketId?: string;
  userId?: string;
  sideConvId?: string;
  capturedAt: number;
  payload: Record<string, unknown>;
}

const NET_EVENT_DATA = "__EXPRESS_SUPPORTS_ZD_NET__";
const NET_EVENT_SYNC_REQ = "__EXPRESS_SUPPORTS_ZD_NET_SYNC__";

const netCache = {
  ticketsById: new Map<string, { ticket: ZdTicket; capturedAt: number }>(),
  commentsByTicketId: new Map<string, { comments: ZdComment[]; capturedAt: number }>(),
  sideConvsByTicketId: new Map<string, ZdSideConvSummary[]>(),
  sideConvEventsByKey: new Map<string, ZdSideConvEvent[]>(),
  userTicketsByUserId: new Map<string, ZdTicket[]>(),
  userEventsByUserId: new Map<string, string[]>(),
  graphqlNotes: [] as string[],
  usersById: new Map<number, ZdUser>(),
};

function cacheUsers(rawUsers: unknown) {
  if (!Array.isArray(rawUsers)) return;
  for (const u of rawUsers) {
    if (u && typeof u === "object" && typeof (u as ZdUser).id === "number") {
      netCache.usersById.set((u as ZdUser).id, u as ZdUser);
    }
  }
}

function extractCommentsFromLotusOrAudits(payload: Record<string, unknown>): ZdComment[] {
  const out: ZdComment[] = [];

  // /api/v2/tickets/:id/comments
  if (Array.isArray(payload.comments)) {
    return payload.comments as ZdComment[];
  }

  // /api/lotus/tickets/:id/conversations
  if (Array.isArray(payload.conversations)) {
    for (const item of payload.conversations as Array<Record<string, unknown>>) {
      if (typeof item.body === "string" || typeof item.plain_body === "string") {
        out.push({
          id: Number(item.id ?? out.length + 1),
          author_id: typeof item.author_id === "number" ? item.author_id : undefined,
          public: typeof item.public === "boolean" ? item.public : true,
          plain_body: typeof item.plain_body === "string" ? item.plain_body : undefined,
          body: typeof item.body === "string" ? item.body : undefined,
          created_at: typeof item.created_at === "string" ? item.created_at : undefined,
          attachments: Array.isArray(item.attachments)
            ? (item.attachments as ZdAttachment[])
            : undefined,
        });
      }
    }
    return out;
  }

  // /api/v2/tickets/:id/audits
  if (Array.isArray(payload.audits)) {
    for (const audit of payload.audits as Array<Record<string, unknown>>) {
      const createdAt = typeof audit.created_at === "string" ? audit.created_at : undefined;
      const events = Array.isArray(audit.events) ? audit.events : [];
      for (const ev of events as Array<Record<string, unknown>>) {
        if (ev.type === "Comment" && (typeof ev.plain_body === "string" || typeof ev.body === "string")) {
          out.push({
            id: Number(ev.id ?? out.length + 1),
            author_id: typeof ev.author_id === "number" ? ev.author_id : undefined,
            public: typeof ev.public === "boolean" ? ev.public : true,
            plain_body: typeof ev.plain_body === "string" ? ev.plain_body : undefined,
            body: typeof ev.body === "string" ? ev.body : undefined,
            created_at: createdAt,
            attachments: Array.isArray(ev.attachments)
              ? (ev.attachments as ZdAttachment[])
              : undefined,
          });
        }
      }
    }
  }

  return out;
}

function ingestNetRecord(rec: NetTapRecord) {
  const payload = rec.payload;
  if (!payload || typeof payload !== "object") return;
  cacheUsers(payload.users);

  if (rec.kind === "ticket" && payload.ticket && typeof payload.ticket === "object") {
    const t = payload.ticket as ZdTicket;
    const tid = rec.ticketId || String(t.id);
    if (tid) {
      netCache.ticketsById.set(tid, { ticket: t, capturedAt: rec.capturedAt });
    }
    return;
  }

  if (
    (rec.kind === "comments" ||
      rec.kind === "lotus_conversations" ||
      rec.kind === "audits") &&
    rec.ticketId
  ) {
    const extracted = extractCommentsFromLotusOrAudits(payload);
    if (extracted.length > 0) {
      const existing = netCache.commentsByTicketId.get(rec.ticketId);
      if (!existing || extracted.length >= existing.comments.length) {
        netCache.commentsByTicketId.set(rec.ticketId, {
          comments: extracted,
          capturedAt: rec.capturedAt,
        });
      }
    }
    return;
  }

  if (rec.kind === "side_conversations" && rec.ticketId && Array.isArray(payload.side_conversations)) {
    netCache.sideConvsByTicketId.set(
      rec.ticketId,
      payload.side_conversations as ZdSideConvSummary[],
    );
    return;
  }

  if (
    rec.kind === "side_conversation_events" &&
    rec.ticketId &&
    rec.sideConvId &&
    Array.isArray(payload.events)
  ) {
    netCache.sideConvEventsByKey.set(
      `${rec.ticketId}:${rec.sideConvId}`,
      payload.events as ZdSideConvEvent[],
    );
    return;
  }

  if (rec.kind === "user_tickets" && rec.userId && Array.isArray(payload.tickets)) {
    netCache.userTicketsByUserId.set(rec.userId, payload.tickets as ZdTicket[]);
    return;
  }

  if (rec.kind === "user_events" && rec.userId && Array.isArray(payload.events)) {
    const notes = (payload.events as Array<Record<string, unknown>>)
      .map((ev) => {
        const desc = typeof ev.description === "string" ? ev.description : "";
        const type = typeof ev.type === "string" ? ev.type : "";
        const source = typeof ev.source === "string" ? ev.source : "";
        const at = typeof ev.created_at === "string" ? ev.created_at : "";
        return [at, source, type, desc].filter(Boolean).join(" — ").slice(0, 280);
      })
      .filter(Boolean)
      .slice(0, 15);
    if (notes.length > 0) {
      netCache.userEventsByUserId.set(rec.userId, notes);
    }
    return;
  }

  if (rec.kind === "graphql") {
    try {
      const raw = JSON.stringify(payload);
      // Capture ticket references or interaction summaries exposed via Zendesk GraphQL
      const ticketRefs = raw.match(/"id"\s*:\s*"?(\d{3,10})"?[^}]{0,220}"subject"\s*:\s*"([^"]{2,140})"/g);
      if (ticketRefs) {
        for (const m of ticketRefs.slice(0, 10)) {
          const clean = m.replace(/["{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, 260);
          if (clean && !netCache.graphqlNotes.includes(clean)) {
            netCache.graphqlNotes.push(clean);
            if (netCache.graphqlNotes.length > 15) netCache.graphqlNotes.shift();
          }
        }
      }
    } catch {
      // ignore
    }
  }
}

function initNetworkTapBridge() {
  if (typeof window === "undefined") return;
  window.addEventListener(NET_EVENT_DATA, (ev: Event) => {
    const detail = (ev as CustomEvent<string>).detail;
    if (typeof detail !== "string") return;
    try {
      const parsed = JSON.parse(detail) as NetTapRecord;
      ingestNetRecord(parsed);
    } catch {
      // ignore
    }
  });
  // Ask MAIN-world tap to replay any Network tab responses captured before document_idle
  window.dispatchEvent(new CustomEvent(NET_EVENT_SYNC_REQ));
}

initNetworkTapBridge();

interface TapCleanMessage {
  author: string;
  role: "customer" | "agent" | "unknown";
  body: string;
  timestamp?: string;
  isInternal?: boolean;
  imageUrls: string[];
}

interface TapCleanTicket {
  ticketId: string;
  subject?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  tags?: string[];
  description?: string;
  via?: {
    source?: {
      rel?: string | null;
      from?: { ticket_id?: number; id?: number };
    };
  };
  messages: TapCleanMessage[];
}

interface TapHistoryPayload {
  currentTicketId: string;
  requester?: { id?: string; name?: string | null; email?: string | null } | null;
  imageUrls?: string[];
  tickets: TapCleanTicket[];
}

let tapReqCounter = 0;

function requestFullConvoHistoryFromTap(
  ticketId: string,
  timeoutMs = 7000,
): Promise<TapHistoryPayload | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = `es_tap_${++tapReqCounter}_${Date.now()}`;
    const timer = window.setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve(null);
    }, timeoutMs);

    function onMessage(event: MessageEvent) {
      if (event.source !== window) return;
      const msg = event.data as {
        source?: string;
        type?: string;
        requestId?: string;
        ok?: boolean;
        payload?: TapHistoryPayload;
      } | null;
      if (
        !msg ||
        msg.source !== "es-zd-tap" ||
        msg.type !== "FETCH_FULL_CONVO_HISTORY_RESULT" ||
        msg.requestId !== requestId
      ) {
        return;
      }
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(msg.ok && msg.payload ? msg.payload : null);
    }

    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        source: "es-zd-tap",
        type: "FETCH_FULL_CONVO_HISTORY",
        requestId,
        ticketId,
      },
      "*",
    );
  });
}

async function fetchZendeskJson<T>(path: string, timeoutMs = 4500): Promise<T | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      credentials: "include",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function mapZdCommentsToMessages(
  comments: ZdComment[],
  usersById: Map<number, ZdUser>,
  maxComments: number,
  maxBodyChars: number,
): { messages: ZendeskMessage[]; imageUrls: string[] } {
  const sliced = comments.length > maxComments ? comments.slice(-maxComments) : comments;
  const messages: ZendeskMessage[] = [];
  const imageUrls: string[] = [];

  for (const c of sliced) {
    const rawBody = (c.plain_body || c.body || "").trim();
    const user = c.author_id !== undefined ? usersById.get(c.author_id) : undefined;
    const author = user?.name || user?.email || (c.public === false ? "Agent (Internal)" : "Unknown");
    const role: ZendeskMessage["role"] =
      user?.role === "end-user"
        ? "customer"
        : user?.role === "agent" || user?.role === "admin" || c.public === false
          ? "agent"
          : "unknown";

    if (rawBody) {
      messages.push({
        author,
        role,
        body: rawBody.slice(0, maxBodyChars),
        ...(c.created_at ? { timestamp: c.created_at } : {}),
        ...(c.public === false ? { isInternal: true } : {}),
      });
    }

    for (const att of c.attachments ?? []) {
      const url = att.mapped_content_url || att.content_url || "";
      const isImg =
        Boolean(att.content_type && /^image\//i.test(att.content_type)) ||
        /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(att.file_name || url);
      if (url && isImg && !isIgnoredImageUrl(url) && !imageUrls.includes(url)) {
        imageUrls.push(url);
      }
    }
  }

  return { messages, imageUrls };
}

async function fetchFullTicketAndHistoryFromZendeskApi(
  ticketId: string,
  fallbackEmail?: string,
): Promise<{
  subject?: string;
  customerEmail?: string;
  customerName?: string;
  ticketStatus?: string;
  ticketTags: string[];
  messages: ZendeskMessage[];
  previousTickets: PreviousTicketContext[];
  sideConversations: SideConversationContext[];
  networkNotes: string[];
  apiImageUrls: string[];
  usedNetworkTap: boolean;
} | null> {
  if (!/\.zendesk\.com$/i.test(window.location.hostname)) {
    return null;
  }

  // Trigger a quick replay sync from MAIN-world network tap in case Zendesk just loaded new data
  window.dispatchEvent(new CustomEvent(NET_EVENT_SYNC_REQ));

  // Prefer full GraphQL BFFConvoLogQuery hydration (exact current + all prior tickets + images)
  const tapHistory = await requestFullConvoHistoryFromTap(ticketId).catch(() => null);
  if (tapHistory && tapHistory.tickets.length > 0) {
    const currentTap = tapHistory.tickets.find((t) => t.ticketId === String(ticketId));
    const followupSourceId =
      currentTap?.via?.source?.from?.ticket_id ||
      (currentTap?.via?.source?.rel === "follow_up" ? currentTap?.via?.source?.from?.id : undefined);

    const toZendeskMessages = (msgs: TapCleanMessage[], limit: number): ZendeskMessage[] =>
      msgs.slice(-limit).map((m) => ({
        author: m.author,
        role: m.role,
        body: m.body,
        ...(m.timestamp ? { timestamp: m.timestamp } : {}),
        ...(m.isInternal ? { isInternal: true } : {}),
      }));

    const currentMsgs = currentTap ? toZendeskMessages(currentTap.messages, 40) : [];
    if (currentMsgs.length === 0 && currentTap?.description?.trim()) {
      currentMsgs.push({
        author: tapHistory.requester?.name || tapHistory.requester?.email || "Customer",
        role: "customer",
        body: currentTap.description.trim().slice(0, 3500),
        ...(currentTap.createdAt ? { timestamp: currentTap.createdAt } : {}),
      });
    }

    const previousTickets: PreviousTicketContext[] = tapHistory.tickets
      .filter((t) => t.ticketId !== String(ticketId))
      .slice(0, 5)
      .map((t) => ({
        ticketId: t.ticketId,
        subject: t.subject || `Ticket #${t.ticketId}`,
        status: t.status,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        tags: t.tags ?? [],
        isFollowupSource:
          followupSourceId !== undefined && String(followupSourceId) === String(t.ticketId),
        messages: toZendeskMessages(t.messages, 15),
      }));

    const requesterId = tapHistory.requester?.id;
    const cachedSideConvs = netCache.sideConvsByTicketId.get(ticketId) ?? [];
    const sideConversations: SideConversationContext[] = cachedSideConvs.slice(0, 4).map((sc) => ({
      id: sc.id,
      subject: sc.subject || "Side Conversation",
      state: sc.state,
      participants: (sc.participants ?? []).map((p) => p.email || p.name || "").filter(Boolean),
      messages: (netCache.sideConvEventsByKey.get(`${ticketId}:${sc.id}`) ?? [])
        .map((ev) => {
          const body = (ev.message?.body || ev.message?.preview_text || "").trim();
          if (!body) return null;
          return {
            author: ev.actor?.name || ev.actor?.email || "Team",
            role: "agent" as const,
            body: body.slice(0, 1500),
            ...(ev.created_at ? { timestamp: ev.created_at } : {}),
            isInternal: true,
          };
        })
        .filter((m): m is NonNullable<typeof m> => m !== null)
        .slice(-8),
    }));

    const networkNotes = [
      ...(requesterId ? netCache.userEventsByUserId.get(String(requesterId)) ?? [] : []),
      ...netCache.graphqlNotes,
    ].slice(0, 15);

    const customerEmail =
      (tapHistory.requester?.email && isLikelyCustomerEmail(tapHistory.requester.email)
        ? tapHistory.requester.email
        : tapHistory.requester?.email) || fallbackEmail;

    if (currentMsgs.length > 0 || previousTickets.length > 0) {
      return {
        subject: currentTap?.subject,
        customerEmail,
        customerName: tapHistory.requester?.name || undefined,
        ticketStatus: currentTap?.status,
        ticketTags: currentTap?.tags ?? [],
        messages: currentMsgs,
        previousTickets,
        sideConversations,
        networkNotes,
        apiImageUrls: (tapHistory.imageUrls ?? []).filter((u) => !isIgnoredImageUrl(u)),
        usedNetworkTap: true,
      };
    }
  }

  const cachedTicket = netCache.ticketsById.get(ticketId);
  const cachedComments = netCache.commentsByTicketId.get(ticketId);
  const cachedSideConvs = netCache.sideConvsByTicketId.get(ticketId);
  const usedNetworkTap = Boolean(cachedTicket || cachedComments);

  const [ticketRes, commentsRes, sideConvRes] = await Promise.all([
    cachedTicket
      ? Promise.resolve({ ticket: cachedTicket.ticket, users: [] as ZdUser[] })
      : fetchZendeskJson<{ ticket?: ZdTicket; users?: ZdUser[] }>(
          `/api/v2/tickets/${encodeURIComponent(ticketId)}?remove_duplicate_fields=true&include=users,custom_statuses`,
        ),
    cachedComments
      ? Promise.resolve({ comments: cachedComments.comments, users: [] as ZdUser[] })
      : fetchZendeskJson<{ comments?: ZdComment[]; users?: ZdUser[] }>(
          `/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json?include=users&sort_order=asc&per_page=100`,
        ),
    cachedSideConvs
      ? Promise.resolve({ side_conversations: cachedSideConvs })
      : fetchZendeskJson<{
          side_conversations?: ZdSideConvSummary[];
        }>(`/api/v2/tickets/${encodeURIComponent(ticketId)}/side_conversations.json`, 2500),
  ]);

  const ticket = ticketRes?.ticket;
  const usersById = new Map<number, ZdUser>(netCache.usersById);
  for (const u of [...(ticketRes?.users ?? []), ...(commentsRes?.users ?? [])]) {
    if (typeof u.id === "number") usersById.set(u.id, u);
  }

  const requester =
    ticket?.requester_id !== undefined ? usersById.get(ticket.requester_id) : undefined;
  const viaFrom = ticket?.via?.source?.from;
  const candidateEmails = [requester?.email, viaFrom?.address, fallbackEmail].filter(
    (e): e is string => Boolean(e),
  );
  const customerEmail =
    candidateEmails.find(isLikelyCustomerEmail) || candidateEmails[0];
  const customerName = requester?.name || viaFrom?.name || undefined;

  const { messages, imageUrls: apiImageUrls } = mapZdCommentsToMessages(
    commentsRes?.comments ?? [],
    usersById,
    40,
    3500,
  );

  // Guaranteed fallback: if ticket.description exists (e.g. from Network tab ticket payload) and no comments were loaded
  if (messages.length === 0 && ticket?.description?.trim()) {
    messages.push({
      author: customerName || customerEmail || "Customer",
      role: "customer",
      body: ticket.description.trim().slice(0, 3500),
      ...(ticket.created_at ? { timestamp: ticket.created_at } : {}),
    });
  }

  // Side conversations (use network tap cache first, then fetch)
  const sideConversations: SideConversationContext[] = [];
  const rawSideConvs = (sideConvRes?.side_conversations ?? []).slice(0, 4);
  if (rawSideConvs.length > 0) {
    const scResults = await Promise.all(
      rawSideConvs.map(async (sc) => {
        if (!sc.id) return null;
        const cachedEvents = netCache.sideConvEventsByKey.get(`${ticketId}:${sc.id}`);
        const eventsRes = cachedEvents
          ? { events: cachedEvents }
          : await fetchZendeskJson<{ events?: ZdSideConvEvent[] }>(
              `/api/v2/tickets/${encodeURIComponent(ticketId)}/side_conversations/${encodeURIComponent(sc.id)}/events.json`,
              2500,
            );
        const scMessages: ZendeskMessage[] = (eventsRes?.events ?? [])
          .map((ev) => {
            const body = (ev.message?.body || ev.message?.preview_text || "").trim();
            if (!body) return null;
            return {
              author: ev.actor?.name || ev.actor?.email || "Team",
              role: "agent" as const,
              body: body.slice(0, 1500),
              ...(ev.created_at ? { timestamp: ev.created_at } : {}),
              isInternal: true,
            };
          })
          .filter((m): m is NonNullable<typeof m> => m !== null)
          .slice(-8);

        return {
          id: sc.id,
          subject: sc.subject || "Side Conversation",
          state: sc.state,
          participants: (sc.participants ?? [])
            .map((p) => p.email || p.name || "")
            .filter(Boolean),
          messages: scMessages,
        } satisfies SideConversationContext;
      }),
    );
    for (const item of scResults) {
      if (item) sideConversations.push(item);
    }
  }

  // Resolve requester_id for previous tickets lookup
  let requesterId = ticket?.requester_id;
  if (!requesterId && customerEmail) {
    for (const u of usersById.values()) {
      if (u.email?.toLowerCase() === customerEmail.toLowerCase()) {
        requesterId = u.id;
        break;
      }
    }
  }
  if (!requesterId && customerEmail) {
    const userSearch = await fetchZendeskJson<{ users?: ZdUser[] }>(
      `/api/v2/users/search.json?query=${encodeURIComponent(customerEmail)}`,
      3000,
    );
    requesterId = userSearch?.users?.find(
      (u) => u.email?.toLowerCase() === customerEmail.toLowerCase(),
    )?.id;
  }

  const followupSourceId =
    ticket?.via?.source?.from?.ticket_id ||
    (ticket?.via?.source?.rel === "follow_up" ? ticket?.via?.source?.from?.id : undefined);

  const priorCandidates: Array<{ ticket: ZdTicket; isFollowupSource: boolean }> = [];
  const seenPriorIds = new Set<string>([String(ticketId)]);

  if (followupSourceId && !seenPriorIds.has(String(followupSourceId))) {
    const cachedParent = netCache.ticketsById.get(String(followupSourceId));
    const parentRes = cachedParent
      ? { ticket: cachedParent.ticket }
      : await fetchZendeskJson<{ ticket?: ZdTicket }>(
          `/api/v2/tickets/${encodeURIComponent(String(followupSourceId))}.json`,
          3000,
        );
    if (parentRes?.ticket) {
      seenPriorIds.add(String(parentRes.ticket.id));
      priorCandidates.push({ ticket: parentRes.ticket, isFollowupSource: true });
    }
  }

  if (requesterId) {
    const cachedUserTickets = netCache.userTicketsByUserId.get(String(requesterId));
    const requestedRes = cachedUserTickets
      ? { tickets: cachedUserTickets }
      : await fetchZendeskJson<{ tickets?: ZdTicket[] }>(
          `/api/v2/users/${requesterId}/tickets/requested.json?sort_by=updated_at&sort_order=desc&per_page=10`,
          3500,
        );
    for (const prev of requestedRes?.tickets ?? []) {
      const pid = String(prev.id);
      if (seenPriorIds.has(pid)) continue;
      seenPriorIds.add(pid);
      priorCandidates.push({
        ticket: prev,
        isFollowupSource: followupSourceId !== undefined && String(followupSourceId) === pid,
      });
      if (priorCandidates.length >= 5) break;
    }
  }

  const previousTickets: PreviousTicketContext[] = [];
  if (priorCandidates.length > 0) {
    const hydrated = await Promise.all(
      priorCandidates.slice(0, 5).map(async ({ ticket: prev, isFollowupSource }) => {
        const cachedPrevComments = netCache.commentsByTicketId.get(String(prev.id));
        const prevCommentsRes = cachedPrevComments
          ? { comments: cachedPrevComments.comments, users: [] as ZdUser[] }
          : await fetchZendeskJson<{
              comments?: ZdComment[];
              users?: ZdUser[];
            }>(
              `/api/v2/tickets/${prev.id}/comments.json?include=users&sort_order=asc&per_page=25`,
              3500,
            );
        const prevUsers = new Map<number, ZdUser>(usersById);
        for (const u of prevCommentsRes?.users ?? []) {
          if (typeof u.id === "number") prevUsers.set(u.id, u);
        }
        const mapped = mapZdCommentsToMessages(
          prevCommentsRes?.comments ?? [],
          prevUsers,
          12,
          1500,
        );
        const prevMessages =
          mapped.messages.length > 0
            ? mapped.messages
            : prev.description?.trim()
              ? [
                  {
                    author: customerName || customerEmail || "Customer",
                    role: "customer" as const,
                    body: prev.description.trim().slice(0, 1500),
                    ...(prev.created_at ? { timestamp: prev.created_at } : {}),
                  },
                ]
              : [];
        return {
          ticketId: String(prev.id),
          subject: prev.subject || prev.raw_subject || `Ticket #${prev.id}`,
          status: prev.status,
          createdAt: prev.created_at,
          updatedAt: prev.updated_at,
          tags: prev.tags ?? [],
          isFollowupSource,
          messages: prevMessages,
        } satisfies PreviousTicketContext;
      }),
    );
    previousTickets.push(...hydrated);
  }

  const networkNotes = [
    ...(requesterId ? netCache.userEventsByUserId.get(String(requesterId)) ?? [] : []),
    ...netCache.graphqlNotes,
  ].slice(0, 15);

  if (!ticket && messages.length === 0 && previousTickets.length === 0) {
    return null;
  }

  return {
    subject: ticket?.subject || ticket?.raw_subject || undefined,
    customerEmail,
    customerName,
    ticketStatus: ticket?.status,
    ticketTags: ticket?.tags ?? [],
    messages,
    previousTickets,
    sideConversations,
    networkNotes,
    apiImageUrls,
    usedNetworkTap,
  };
}

function isAttachmentThumbnailEl(el: Element): boolean {
  return Boolean(
    el.closest(
      '[class*="attachment-thumbnail"], [data-test-id*="attachment-thumbnail"], [data-test-id*="attachment"]',
    ) ||
      (typeof (el as HTMLElement).className === "string" &&
        /attachment-thumbnail/i.test((el as HTMLElement).className)),
  );
}

function isIgnoredImageUrl(url: string): boolean {
  return /avatar|gravatar|emoji|twemoji|zdstatic\.com\/.*\/icons?|shopifycloud\/shopify\/assets\/themes_support\/|soundestlink\.com|\/image\/newsletter\/|omnisend|klaviyo|mailchimp|list-manage\.com|sendgrid\.net|hubspot|mailgun|mandrillapp|constantcontact|doubleclick\.net|google-analytics|facebook\.com\/tr|spacer|pixel|beacon/i.test(
    url,
  );
}

function isAllowedExtensionImageHost(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl, window.location.href);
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

function shouldIncludeCredentials(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl, window.location.href);
    return (
      hostname.endsWith(".zendesk.com") ||
      hostname.endsWith(".zdusercontent.com") ||
      hostname.endsWith(".zendesk-attachments.com")
    );
  } catch {
    return false;
  }
}

function isLikelyTicketImage(img: HTMLImageElement): boolean {
  if (!isVisible(img)) return false;
  const src = (img.currentSrc || img.src || "").toLowerCase();
  if (!src || src.startsWith("data:image/svg") || src.endsWith(".svg")) return false;
  if (isIgnoredImageUrl(src)) return false;
  if (img.closest('[data-test-id*="avatar"], .avatar, [class*="Avatar"]')) return false;

  if (isAttachmentThumbnailEl(img)) return true;

  const rect = img.getBoundingClientRect();
  if (rect.width < 48 || rect.height < 48) return false;
  return true;
}

async function blobToScaledDataUrl(blob: Blob): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const maxDim = 1024;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch {
    return null;
  }
}

async function fetchViaBackground(url: string): Promise<string | null> {
  try {
    if (!chrome.runtime?.id) return null;
    const res = await new Promise<{ ok?: boolean; data?: { dataUrl?: string } }>(
      (resolve) => {
        chrome.runtime.sendMessage(
          { type: "FETCH_IMAGE_DATA_URL", url },
          (response) => {
            if (chrome.runtime.lastError) {
              resolve({});
              return;
            }
            resolve(response || {});
          },
        );
      },
    );
    const rawDataUrl = res?.data?.dataUrl;
    if (!rawDataUrl) return null;
    const blob = await fetch(rawDataUrl).then((r) => r.blob());
    return blobToScaledDataUrl(blob);
  } catch {
    return null;
  }
}

async function imageSrcToDataUrl(src: string): Promise<string | null> {
  if (!src || isIgnoredImageUrl(src)) return null;
  if (src.startsWith("data:image/")) {
    return src.length <= 800_000 ? src : null;
  }
  if (!isAllowedExtensionImageHost(src)) {
    return null;
  }
  try {
    const res = await fetch(src, {
      credentials: shouldIncludeCredentials(src) ? "include" : "omit",
    });
    if (res.ok) {
      const blob = await res.blob();
      const scaled = await blobToScaledDataUrl(blob);
      if (scaled) return scaled;
    }
  } catch {
    // CORS or cross-origin redirect; fall back to extension service worker ONLY for permitted hosts
  }
  return fetchViaBackground(src);
}

function extractCssBackgroundImageUrl(el: HTMLElement): string | null {
  const bg = window.getComputedStyle(el).backgroundImage;
  if (!bg || bg === "none") return null;
  const match = bg.match(/url\(["']?([^"')]+)["']?\)/i);
  return match ? match[1] : null;
}

function drawImageElToDataUrl(img: HTMLImageElement): string | null {
  try {
    if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) {
      return null;
    }
    const maxDim = 1024;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.82);
  } catch {
    return null;
  }
}

async function extractTicketImages(root: HTMLElement): Promise<string[]> {
  const results: string[] = [];
  const seenUrls = new Set<string>();

  const pushUnique = (dataUrl: string | null): boolean => {
    if (!dataUrl || results.includes(dataUrl)) return false;
    results.push(dataUrl);
    return true;
  };

  // 1) Process each Zendesk attachment card once (prefer full-res href, fall back to thumb img)
  const attachmentCards = Array.from(
    root.querySelectorAll<HTMLElement>('[data-test-id="attachment-thumbnail"]'),
  ).filter(isVisible);

  for (const card of attachmentCards) {
    if (results.length >= 4) break;
    const labelText = (
      card.querySelector<HTMLElement>('[data-test-id="attachment-thumbnail-label"]')
        ?.innerText ||
      card.getAttribute("aria-label") ||
      ""
    ).toLowerCase();
    const img = card.querySelector<HTMLImageElement>(
      '[data-test-id="attachment-thumbnail-image-thumbnail"], img',
    );
    const linkHref =
      card instanceof HTMLAnchorElement
        ? card.href
        : card.closest<HTMLAnchorElement>("a[href]")?.href ||
          card.querySelector<HTMLAnchorElement>("a[href]")?.href ||
          "";

    const looksLikeImage =
      Boolean(img) ||
      /\b(png|jpe?g|webp|gif|bmp)\b/i.test(labelText) ||
      /\.(png|jpe?g|webp|gif)(\?|$)/i.test(linkHref);
    if (!looksLikeImage) continue;

    let loaded = false;
    if (linkHref && !seenUrls.has(linkHref)) {
      seenUrls.add(linkHref);
      loaded = pushUnique(await imageSrcToDataUrl(linkHref));
    }

    if (!loaded && img) {
      const thumbSrc = img.currentSrc || img.src;
      if (thumbSrc && !seenUrls.has(thumbSrc)) {
        seenUrls.add(thumbSrc);
        loaded = pushUnique(await imageSrcToDataUrl(thumbSrc));
      }
      if (!loaded) {
        pushUnique(drawImageElToDataUrl(img));
      }
    }
  }

  // 2) Scan standalone attachment thumbnails & inline images inside visible conversation comments
  const commentScope = Array.from(
    root.querySelectorAll<HTMLElement>(
      '[data-test-id="omni-log-comment-item"], [data-test-id="omni-log-item"], [data-test-id="ticket-audit-comment"], [data-test-id="conversation-message"], .zd-comment, .comment',
    ),
  ).filter(isVisible);

  const searchRoots = commentScope.length > 0 ? commentScope : [root];

  for (const container of searchRoots) {
    if (results.length >= 4) break;
    for (const img of Array.from(container.querySelectorAll<HTMLImageElement>("img"))) {
      if (results.length >= 4) break;
      if (img.closest('[data-test-id="attachment-thumbnail"]')) continue;
      if (!isLikelyTicketImage(img)) continue;
      const src = img.currentSrc || img.src;
      if (!src || seenUrls.has(src)) continue;
      seenUrls.add(src);
      if (!pushUnique(await imageSrcToDataUrl(src))) {
        pushUnique(drawImageElToDataUrl(img));
      }
    }

    for (const link of Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
      if (results.length >= 4) break;
      if (link.matches('[data-test-id="attachment-thumbnail"]')) continue;
      if (!isVisible(link)) continue;
      const href = link.href || "";
      if (
        !seenUrls.has(href) &&
        !isIgnoredImageUrl(href) &&
        (/\/attachments\/token\//i.test(href) ||
          /\.(png|jpe?g|webp|gif)(\?|$)/i.test(href))
      ) {
        seenUrls.add(href);
        pushUnique(await imageSrcToDataUrl(href));
      }
    }
  }

  return results;
}

export function extractZendeskTicketSync(): ZendeskTicketPayload | null {
  const ticketId = getTicketIdFromUrl();
  if (!ticketId) return null;

  const root = getActiveWorkspaceRoot(ticketId);

  const subject = queryVisibleText(root, [
    'input[data-test-id="ticket-pane-subject"]',
    '[data-test-id="ticket-pane-subject"]',
    'input[data-test-id="omni-header-subject"]',
    'input[aria-label="Subject"]',
    "h1",
  ]);

  const customerName = queryVisibleTextAcross(getSearchScopes(root), [
    '[data-test-id="customer-context-name"]',
    '[data-test-id="requester-name"]',
    '[data-test-id="omni-requester-name"]',
    '[data-test-id="ticket-pane-requester"] button',
  ]);

  const customerEmail = findCustomerEmail(root);
  const messages = extractMessages(root);
  const interactionHistoryNotes = extractInteractionHistoryDom(root);
  const combined = `${subject} ${messages.map((m) => m.body).join(" ")} ${interactionHistoryNotes.join(" ")}`;
  const orderMatch = combined.match(/#([0-9]{4,8})\b/);

  return {
    ticketId,
    subject: subject || `Zendesk Ticket #${ticketId}`,
    customerEmail,
    customerName: customerName || undefined,
    orderNumberHint: orderMatch ? `#${orderMatch[1]}` : undefined,
    ticketTags: [],
    messages,
    previousTickets: [],
    sideConversations: [],
    interactionHistoryNotes,
    images: [],
    ticketUrl: window.location.href,
  };
}

export async function extractZendeskTicket(options?: {
  includeHistory?: boolean;
}): Promise<ZendeskTicketPayload | null> {
  const base = extractZendeskTicketSync();
  if (!base) return null;

  // Lightweight mode for tab switches & URL previews: use already-captured Network cache only (0 extra API calls)
  if (!options?.includeHistory) {
    window.dispatchEvent(new CustomEvent(NET_EVENT_SYNC_REQ));
    const cachedTicket = netCache.ticketsById.get(base.ticketId)?.ticket;
    const requester =
      cachedTicket?.requester_id !== undefined
        ? netCache.usersById.get(cachedTicket.requester_id)
        : undefined;
    const viaFrom = cachedTicket?.via?.source?.from;
    const candidateEmails = [requester?.email, viaFrom?.address, base.customerEmail].filter(
      (e): e is string => Boolean(e),
    );
    return {
      ...base,
      subject: cachedTicket?.subject || cachedTicket?.raw_subject || base.subject,
      customerEmail: candidateEmails.find(isLikelyCustomerEmail) || candidateEmails[0],
      customerName: requester?.name || viaFrom?.name || base.customerName,
    };
  }

  const root = getActiveWorkspaceRoot(base.ticketId);

  const [domImages, apiData] = await Promise.all([
    extractTicketImages(root),
    fetchFullTicketAndHistoryFromZendeskApi(base.ticketId, base.customerEmail),
  ]);

  const images = [...domImages];
  if (apiData?.apiImageUrls?.length) {
    for (const url of apiData.apiImageUrls) {
      if (images.length >= 6) break;
      const dataUrl = await imageSrcToDataUrl(url);
      if (dataUrl && !images.includes(dataUrl)) {
        images.push(dataUrl);
      }
    }
  }

  const sidebarSummary = extractSidebarFields(root);
  let mergedMessages = base.messages;
  if (apiData && apiData.messages.length > 0) {
    mergedMessages = sidebarSummary
      ? [
          {
            author: "Zendesk Ticket Fields",
            role: "unknown" as const,
            body: sidebarSummary,
          },
          ...apiData.messages,
        ]
      : apiData.messages;
  }

  const previousTickets = apiData?.previousTickets ?? [];
  const sideConversations = apiData?.sideConversations ?? [];
  const interactionHistoryNotes = Array.from(
    new Set([
      ...(apiData?.networkNotes ?? []),
      ...(base.interactionHistoryNotes ?? []),
    ]),
  ).slice(0, 20);
  const subject = apiData?.subject || base.subject;
  const customerEmail = apiData?.customerEmail || base.customerEmail;
  const customerName = apiData?.customerName || base.customerName;

  // Re-check order number hint across current ticket + previous tickets + side conversations
  let orderNumberHint = base.orderNumberHint;
  if (!orderNumberHint) {
    const allContextText = [
      subject,
      ...mergedMessages.map((m) => m.body),
      ...previousTickets.flatMap((pt) => [pt.subject, ...(pt.messages ?? []).map((m) => m.body)]),
      ...sideConversations.flatMap((sc) => [sc.subject, ...(sc.messages ?? []).map((m) => m.body)]),
      ...interactionHistoryNotes,
    ].join(" ");
    const m =
      allContextText.match(/order\s*#?\s*([0-9]{4,8})\b/i) ||
      allContextText.match(/#([0-9]{4,8})\b/);
    if (m) orderNumberHint = `#${m[1]}`;
  }

  return {
    ...base,
    subject,
    customerEmail,
    customerName,
    orderNumberHint,
    ticketStatus: apiData?.ticketStatus,
    ticketTags: apiData?.ticketTags ?? [],
    messages: mergedMessages,
    previousTickets,
    sideConversations,
    interactionHistoryNotes,
    images: images.slice(0, 6),
  };
}

export function captureZendeskDomSnapshot() {
  const ticketId = getTicketIdFromUrl();
  const root = ticketId ? getActiveWorkspaceRoot(ticketId) : document.body;

  const testIds = Array.from(root.querySelectorAll("[data-test-id]"))
    .filter(isVisible)
    .map((el) => ({
      testId: el.getAttribute("data-test-id"),
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role"),
      ariaLabel: el.getAttribute("aria-label"),
      textPreview:
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el.value.slice(0, 120)
          : (el as HTMLElement).innerText.trim().slice(0, 120),
    }))
    .slice(0, 150);

  const editors = Array.from(
    root.querySelectorAll('[contenteditable="true"], textarea'),
  )
    .filter(isVisible)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      testId: el.getAttribute("data-test-id"),
      ariaLabel: el.getAttribute("aria-label"),
      role: el.getAttribute("role"),
      className: typeof el.className === "string" ? el.className.slice(0, 100) : "",
    }));

  const iframes = Array.from(document.querySelectorAll("iframe"))
    .filter(isVisible)
    .map((f) => ({
      title: f.title,
      src: f.src.slice(0, 140),
    }));

  return {
    capturedAt: new Date().toISOString(),
    url: window.location.href,
    ticketId,
    extractedTicket: extractZendeskTicketSync(),
    visibleTestIds: testIds,
    visibleEditors: editors,
    visibleIframes: iframes,
  };
}

function findComposerElement(
  root: HTMLElement,
): { el: HTMLElement | HTMLTextAreaElement; selector: string } | null {
  const editorSelectors = [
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

  const searchDocs: ParentNode[] = [root, document.body];
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!isVisible(frame)) continue;
    try {
      if (frame.contentDocument?.body) {
        searchDocs.push(frame.contentDocument.body);
      }
    } catch {
      // cross-origin iframe
    }
  }

  for (const container of searchDocs) {
    for (const selector of editorSelectors) {
      const matches = Array.from(container.querySelectorAll(selector));
      for (const el of matches) {
        if (el.closest("#express-supports-sidebar-launcher")) continue;
        if (!isVisible(el)) continue;
        return {
          el: el as HTMLElement | HTMLTextAreaElement,
          selector,
        };
      }
    }

    // Broad fallback for visible rich-text reply boxes inside the active ticket workspace
    const editableFallbacks = Array.from(
      container.querySelectorAll<HTMLElement>('[contenteditable="true"]'),
    );
    for (const el of editableFallbacks) {
      if (el.closest("#express-supports-sidebar-launcher")) continue;
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height >= 40 && rect.width >= 150) {
        return { el, selector: '[contenteditable="true"]' };
      }
    }
  }

  return null;
}

function tryOpenCollapsedComposer(root: HTMLElement): boolean {
  const triggerSelectors = [
    '[data-test-id="omni-composer-reply-button"]',
    '[data-test-id="omnichannel-composer-trigger"]',
    'button[aria-label*="Public reply" i]',
  ];
  for (const sel of triggerSelectors) {
    const btn = root.querySelector<HTMLElement>(sel);
    if (btn && isVisible(btn)) {
      btn.click();
      return true;
    }
  }
  return false;
}

function setTextareaValueReactSafe(
  textarea: HTMLTextAreaElement,
  value: string,
): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  if (setter) {
    setter.call(textarea, value);
  } else {
    textarea.value = value;
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.dispatchEvent(new Event("change", { bubbles: true }));
}

function insertIntoContentEditable(el: HTMLElement, replyText: string): boolean {
  el.scrollIntoView({ block: "nearest" });
  el.focus();

  const doc = el.ownerDocument;
  const win = doc.defaultView ?? window;

  const escapeHtml = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  const paragraphs = replyText
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("");

  try {
    const selection = win.getSelection();
    if (selection) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    const insertedViaHtml = doc.execCommand("insertHTML", false, paragraphs);
    if (insertedViaHtml && el.innerText.trim().length > 0) {
      return true;
    }

    const insertedViaExec = doc.execCommand("insertText", false, replyText);
    if (insertedViaExec && el.innerText.trim().length > 0) {
      return true;
    }
  } catch {
    // fall through to paste / direct DOM fallback
  }

  try {
    const dt = new DataTransfer();
    dt.setData("text/plain", replyText);
    dt.setData("text/html", paragraphs);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
    if (el.innerText.trim().length > 0) {
      return true;
    }
  } catch {
    // fall through
  }

  // Last-resort DOM paragraph write + input events
  el.innerHTML = paragraphs || `<p>${escapeHtml(replyText)}</p>`;
  el.dispatchEvent(
    new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: replyText,
    }),
  );
  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "insertText",
      data: replyText,
    }),
  );
  return el.innerText.trim().length > 0;
}

export async function insertReplyIntoZendesk(
  replyText: string,
): Promise<{ inserted: boolean; selector?: string; reason?: string }> {
  const ticketId = getTicketIdFromUrl();
  const root = ticketId ? getActiveWorkspaceRoot(ticketId) : document.body;

  let match = findComposerElement(root);
  if (!match && tryOpenCollapsedComposer(root)) {
    await new Promise((r) => setTimeout(r, 220));
    match = findComposerElement(root);
  }

  if (!match) {
    return {
      inserted: false,
      reason: "No visible reply editor found in Zendesk. Click into the reply box once and retry.",
    };
  }

  const { el, selector } = match;
  el.focus();

  if (el instanceof HTMLTextAreaElement) {
    setTextareaValueReactSafe(el, replyText);
    return { inserted: true, selector };
  }

  if (el.isContentEditable) {
    const ok = insertIntoContentEditable(el, replyText);
    return ok
      ? { inserted: true, selector }
      : { inserted: false, selector, reason: "Editor rejected programmatic text insertion." };
  }

  return { inserted: false, selector, reason: "Unsupported editor element." };
}
