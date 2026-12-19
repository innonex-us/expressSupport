/**
 * Passive MAIN-world network tap + GraphQL BFFConvoLogQuery hydrator for Zendesk Agent Workspace.
 * Mirrors the exact JSON payloads Zendesk loads in Chrome's Network tab (REST + GraphQL)
 * and paginates BFFConvoLogQuery across the current ticket and the requester's prior tickets.
 */
(() => {
  const EVENT_DATA = "__EXPRESS_SUPPORTS_ZD_NET__";
  const EVENT_SYNC_REQ = "__EXPRESS_SUPPORTS_ZD_NET_SYNC__";
  const POST_SOURCE = "es-zd-tap";
  const MAX_RECORDS = 40;
  const MAX_PAGES = 25;
  const CONCURRENCY = 4;

  interface NetRecord {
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
    payload: unknown;
  }

  interface GraphqlTemplate {
    url: string;
    headers: Record<string, string>;
    bodyObj: Record<string, unknown> & {
      operationName?: string;
      variables?: Record<string, unknown>;
    };
  }

  interface ConvoCapture {
    basePayload: Record<string, unknown>;
    template: GraphqlTemplate;
  }

  const win = window as unknown as {
    __esZdNetInstalled?: boolean;
    __esZdNetRecords?: NetRecord[];
  };

  if (win.__esZdNetInstalled) return;
  win.__esZdNetInstalled = true;
  win.__esZdNetRecords = [];

  const convoCaptures = new Map<string, ConvoCapture>();
  const ticketRequesters = new Map<string, string>();
  let latestTemplate: GraphqlTemplate | null = null;
  let latestHeaders: Record<string, string> = {};

  function headersToObject(headers: HeadersInit | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    if (headers instanceof Headers) {
      headers.forEach((value, key) => {
        out[key] = value;
      });
    } else if (Array.isArray(headers)) {
      for (const [key, value] of headers) {
        out[key] = value;
      }
    } else if (typeof headers === "object") {
      for (const [key, value] of Object.entries(headers)) {
        if (typeof value === "string") out[key] = value;
      }
    }
    return out;
  }

  function safeJsonParse(text: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  function stripHtml(html: string): string {
    if (!html || typeof html !== "string") return "";
    const div = document.createElement("div");
    div.innerHTML = html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/div>/gi, "\n")
      .replace(/<\/p>/gi, "\n");
    return (div.textContent || div.innerText || "")
      .replace(/\u00a0/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function mergeConvoPayloads(
    basePayload: Record<string, unknown>,
    pagePayload: Record<string, unknown>,
  ): Record<string, unknown> {
    const cloned = structuredClone(basePayload);
    const baseTicket = (cloned?.data as Record<string, unknown> | undefined)?.ticket as
      | Record<string, unknown>
      | undefined;
    const nextTicket = (pagePayload?.data as Record<string, unknown> | undefined)?.ticket as
      | Record<string, unknown>
      | undefined;
    const baseEvents = baseTicket?.conversationEvents as
      | { edges?: Array<{ node?: { id?: string }; cursor?: string }>; pageInfo?: Record<string, unknown> }
      | undefined;
    const nextEvents = nextTicket?.conversationEvents as
      | { edges?: Array<{ node?: { id?: string }; cursor?: string }>; pageInfo?: Record<string, unknown> }
      | undefined;
    if (!baseEvents || !nextEvents) return cloned;

    const seen = new Set<string>();
    const mergedEdges: Array<{ node?: { id?: string }; cursor?: string }> = [];

    for (const edge of baseEvents.edges || []) {
      const key = edge?.node?.id || edge?.cursor;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      mergedEdges.push(edge);
    }

    for (const edge of nextEvents.edges || []) {
      const key = edge?.node?.id || edge?.cursor;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      mergedEdges.push(edge);
    }

    baseEvents.edges = mergedEdges;
    if (nextEvents.pageInfo) {
      baseEvents.pageInfo = {
        ...baseEvents.pageInfo,
        hasNextPage: nextEvents.pageInfo.hasNextPage,
        endCursor: nextEvents.pageInfo.endCursor,
      };
    }

    return cloned;
  }

  function classifyUrl(rawUrl: string): Omit<NetRecord, "capturedAt" | "payload"> | null {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return null;
    }
    if (parsed.origin !== window.location.origin) return null;
    const p = parsed.pathname;

    let m = p.match(/^\/api\/v2\/tickets\/(\d+)(?:\.json)?$/i);
    if (m) return { kind: "ticket", url: parsed.href, ticketId: m[1] };

    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/comments(?:\.json)?$/i);
    if (m) return { kind: "comments", url: parsed.href, ticketId: m[1] };

    m = p.match(/^\/api\/lotus\/tickets\/(\d+)\/conversations(?:\.json)?$/i);
    if (m) return { kind: "lotus_conversations", url: parsed.href, ticketId: m[1] };

    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/audits(?:\.json)?$/i);
    if (m) return { kind: "audits", url: parsed.href, ticketId: m[1] };

    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/side_conversations(?:\.json)?$/i);
    if (m) return { kind: "side_conversations", url: parsed.href, ticketId: m[1] };

    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/side_conversations\/([^/]+)\/events(?:\.json)?$/i);
    if (m) {
      return {
        kind: "side_conversation_events",
        url: parsed.href,
        ticketId: m[1],
        sideConvId: m[2],
      };
    }

    m = p.match(/^\/api\/v2\/users\/(\d+)\/tickets(?:\/(?:requested|ccd|assigned))?(?:\.json)?$/i);
    if (m) return { kind: "user_tickets", url: parsed.href, userId: m[1] };

    m = p.match(/^\/api\/v2\/users\/(\d+)\/events(?:\.json)?$/i);
    if (m) return { kind: "user_events", url: parsed.href, userId: m[1] };

    if (/\/graphql$/i.test(p)) {
      return { kind: "graphql", url: parsed.href };
    }

    return null;
  }

  function recordAndEmit(meta: Omit<NetRecord, "capturedAt" | "payload">, payload: unknown) {
    if (!payload || typeof payload !== "object") return;

    if (meta.kind === "graphql") {
      try {
        const preview = JSON.stringify(payload).slice(0, 1200);
        if (!/ticket|comment|conversation|interaction|event|requester|history/i.test(preview)) {
          return;
        }
      } catch {
        return;
      }
    }

    const record: NetRecord = {
      ...meta,
      capturedAt: Date.now(),
      payload,
    };

    const list = win.__esZdNetRecords!;
    const existingIdx = list.findIndex(
      (r) =>
        r.kind === record.kind &&
        r.ticketId === record.ticketId &&
        r.userId === record.userId &&
        r.sideConvId === record.sideConvId &&
        (record.kind !== "graphql" || r.url === record.url),
    );
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
    }
    list.push(record);
    if (list.length > MAX_RECORDS) {
      list.splice(0, list.length - MAX_RECORDS);
    }

    try {
      window.dispatchEvent(
        new CustomEvent(EVENT_DATA, {
          detail: JSON.stringify(record),
        }),
      );
    } catch {
      // ignore serialization errors
    }
  }

  window.addEventListener(EVENT_SYNC_REQ, () => {
    const list = win.__esZdNetRecords ?? [];
    for (const rec of list) {
      try {
        window.dispatchEvent(
          new CustomEvent(EVENT_DATA, {
            detail: JSON.stringify(rec),
          }),
        );
      } catch {
        // ignore
      }
    }
  });

  // 1. Hook window.fetch passively (REST + GraphQL BFFConvoLogQuery)
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function patchedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input?.url || "";
      const meta = rawUrl ? classifyUrl(rawUrl) : null;

      let bodyText: string | null = null;
      let headerObj: Record<string, string> | null = null;

      const isZendeskApi =
        typeof rawUrl === "string" &&
        (rawUrl.includes("/api/graphql") || rawUrl.includes("/api/v2/"));

      if (isZendeskApi) {
        if (init && typeof init.body === "string") {
          bodyText = init.body;
        } else if (input instanceof Request) {
          try {
            bodyText = await input.clone().text();
          } catch {
            bodyText = null;
          }
        }
        headerObj = headersToObject(
          init?.headers || (input instanceof Request ? input.headers : undefined),
        );
        if (headerObj["x-csrf-token"]) {
          latestHeaders = headerObj;
        }
      }

      const response = await origFetch.apply(this, [input, init]);

      if (meta && response && response.ok) {
        const ct = response.headers.get("content-type") || "";
        if (ct.includes("json")) {
          response
            .clone()
            .json()
            .then((data) => {
              recordAndEmit(meta, data);

              if (meta.kind === "ticket" && meta.ticketId) {
                const reqId = (data as { ticket?: { requester_id?: unknown } })?.ticket?.requester_id;
                if (reqId) ticketRequesters.set(meta.ticketId, String(reqId));
              }

              if (rawUrl.includes("/api/graphql") && bodyText) {
                const bodyObj = safeJsonParse(bodyText) as GraphqlTemplate["bodyObj"] | null;
                const opHeader =
                  headerObj?.["x-zendesk-lotus-graphql-operation"] ||
                  headerObj?.["X-Zendesk-Lotus-Graphql-Operation"];

                if (
                  bodyObj &&
                  (bodyObj.operationName === "BFFConvoLogQuery" ||
                    opHeader === "query/BFFConvoLogQuery")
                ) {
                  const ticketNode = (data as { data?: { ticket?: { id?: unknown; conversationEvents?: unknown } } })?.data?.ticket;
                  const ticketId = String(
                    ticketNode?.id || bodyObj?.variables?.ticketId || "",
                  );
                  if (ticketId && ticketNode?.conversationEvents) {
                    const template: GraphqlTemplate = {
                      url: rawUrl,
                      headers: headerObj || {},
                      bodyObj,
                    };
                    latestTemplate = template;
                    const cursor = bodyObj?.variables?.cursor || null;
                    const existing = convoCaptures.get(ticketId);
                    if (!cursor || !existing) {
                      convoCaptures.set(ticketId, {
                        basePayload: data as Record<string, unknown>,
                        template,
                      });
                    } else {
                      existing.basePayload = mergeConvoPayloads(
                        existing.basePayload,
                        data as Record<string, unknown>,
                      );
                      existing.template = template;
                    }
                  }
                } else if (
                  bodyObj &&
                  (bodyObj.operationName === "ticket" || opHeader === "query/ticket")
                ) {
                  const ticketNode = (data as { data?: { ticket?: { id?: unknown; requester?: { id?: unknown } } } })?.data?.ticket;
                  const ticketId = String(ticketNode?.id || bodyObj?.variables?.id || "");
                  const reqId = ticketNode?.requester?.id;
                  if (ticketId && reqId) {
                    ticketRequesters.set(ticketId, String(reqId));
                  }
                }
              }
            })
            .catch(() => undefined);
        }
      }

      return response;
    };
  }

  // 2. Hook XMLHttpRequest passively
  const XhrProto = XMLHttpRequest.prototype;
  const origOpen = XhrProto.open;
  const origSend = XhrProto.send;

  XhrProto.open = function patchedOpen(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    try {
      (this as unknown as { __esUrl?: string }).__esUrl = String(url);
    } catch {
      // ignore
    }
    return origOpen.call(
      this,
      method,
      url,
      async ?? true,
      username ?? null,
      password ?? null,
    );
  };

  XhrProto.send = function patchedSend(body?: Document | XMLHttpRequestBodyInit | null) {
    const rawUrl = (this as unknown as { __esUrl?: string }).__esUrl;
    const meta = rawUrl ? classifyUrl(rawUrl) : null;
    if (meta) {
      this.addEventListener("load", function onLoad() {
        try {
          if (this.status < 200 || this.status >= 300) return;
          if (this.responseType && this.responseType !== "text" && this.responseType !== "json") {
            return;
          }
          const data =
            this.responseType === "json"
              ? this.response
              : typeof this.responseText === "string" && this.responseText.trim().startsWith("{")
                ? JSON.parse(this.responseText)
                : null;
          if (data) recordAndEmit(meta, data);
        } catch {
          // ignore malformed JSON
        }
      });
    }
    return origSend.call(this, body ?? null);
  };

  // --- Full GraphQL BFFConvoLogQuery pagination & history extraction ---
  async function fetchSingleConvoPage(
    template: GraphqlTemplate,
    ticketId: string,
    cursor: string | null,
  ): Promise<Record<string, unknown>> {
    const nextVariables: Record<string, unknown> = {
      ...(template.bodyObj.variables || {}),
      ticketId: String(ticketId),
      pageSize: 100,
    };
    if (cursor) {
      nextVariables.cursor = cursor;
    } else {
      delete nextVariables.cursor;
    }

    const headers: Record<string, string> = {
      ...(template.headers || {}),
      "content-type": "application/json",
    };

    const res = await origFetch(template.url, {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify({
        ...template.bodyObj,
        variables: nextVariables,
      }),
    });

    if (!res.ok) {
      throw new Error(`GraphQL HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async function fetchJsonGet(url: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (latestHeaders["x-csrf-token"]) {
      headers["x-csrf-token"] = latestHeaders["x-csrf-token"];
    }
    const res = await origFetch(url, {
      method: "GET",
      headers,
      credentials: "include",
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async function getFullConvoForTicket(ticketId: string): Promise<Record<string, unknown> | null> {
    const id = String(ticketId);
    let entry = convoCaptures.get(id);

    if (!entry) {
      if (!latestTemplate) return null;
      const firstPage = await fetchSingleConvoPage(latestTemplate, id, null);
      if (!(firstPage?.data as { ticket?: { conversationEvents?: unknown } } | undefined)?.ticket?.conversationEvents) {
        return null;
      }
      entry = { basePayload: firstPage, template: latestTemplate };
      convoCaptures.set(id, entry);
    }

    let merged = structuredClone(entry.basePayload);
    let pageInfo = (
      (merged?.data as { ticket?: { conversationEvents?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string } } } })
        ?.ticket?.conversationEvents?.pageInfo
    );
    let pagesFetched = 0;

    while (pageInfo?.hasNextPage && pageInfo?.endCursor && pagesFetched < MAX_PAGES) {
      pagesFetched += 1;
      const nextPage = await fetchSingleConvoPage(entry.template, id, pageInfo.endCursor);
      if (!(nextPage?.data as { ticket?: { conversationEvents?: unknown } })?.ticket?.conversationEvents) {
        break;
      }
      merged = mergeConvoPayloads(merged, nextPage);
      pageInfo = (
        (merged?.data as { ticket?: { conversationEvents?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string } } } })
          ?.ticket?.conversationEvents?.pageInfo
      );
    }

    entry.basePayload = merged;
    return merged;
  }

  async function getRequesterInfo(ticketId: string) {
    let requesterId = ticketRequesters.get(String(ticketId)) || null;
    let ticketMeta: Record<string, unknown> | null = null;

    try {
      const json = await fetchJsonGet(
        `${window.location.origin}/api/v2/tickets/${encodeURIComponent(ticketId)}.json?include=users`,
      );
      ticketMeta = (json?.ticket as Record<string, unknown>) || null;
      if (!requesterId && ticketMeta?.requester_id) {
        requesterId = String(ticketMeta.requester_id);
        ticketRequesters.set(String(ticketId), requesterId);
      }
      const users = Array.isArray(json?.users) ? (json.users as Array<Record<string, unknown>>) : [];
      const userObj = users.find((u) => String(u.id) === String(requesterId));
      if (userObj) {
        return {
          requesterId,
          requester: {
            id: String(userObj.id),
            name: (userObj.name as string) || null,
            email: (userObj.email as string) || null,
          },
          ticketMeta,
        };
      }
    } catch {
      // Fallback below
    }

    return { requesterId, requester: requesterId ? { id: requesterId, name: null, email: null } : null, ticketMeta };
  }

  async function fetchAllRequestedTickets(requesterId: string): Promise<Array<Record<string, unknown>>> {
    const allTickets: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    let nextUrl: string | null = `${window.location.origin}/api/v2/users/${encodeURIComponent(
      requesterId,
    )}/tickets/requested.json?per_page=100&sort_order=desc&sort_by=id&exclude_count=true&exclude_archived=false`;
    let pages = 0;

    while (nextUrl && pages < 5) {
      pages += 1;
      const json = await fetchJsonGet(nextUrl);
      const tickets = Array.isArray(json?.tickets) ? (json.tickets as Array<Record<string, unknown>>) : [];
      for (const t of tickets) {
        const key = String(t?.id || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        allTickets.push(t);
      }
      nextUrl = typeof json?.next_page === "string" ? json.next_page : null;
    }

    return allTickets;
  }

  const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|heic|avif)(\?|$)/i;
  const IGNORED_IMAGE_RE =
    /avatar|gravatar|emoji|twemoji|zdstatic\.com\/.*\/icons?|shopifycloud\/shopify\/assets\/themes_support\/|soundestlink\.com|\/image\/newsletter\/|omnisend|klaviyo|mailchimp|list-manage\.com|sendgrid\.net|hubspot|mailgun|mandrillapp|constantcontact|doubleclick\.net|google-analytics|facebook\.com\/tr|spacer|pixel|beacon/i;

  function isImageAsset(contentType?: string, fileName?: string, url?: string): boolean {
    if (typeof url === "string" && IGNORED_IMAGE_RE.test(url)) {
      return false;
    }
    if (typeof contentType === "string" && contentType.toLowerCase().startsWith("image/")) {
      return true;
    }
    if (typeof fileName === "string" && IMAGE_EXT_RE.test(fileName)) {
      return true;
    }
    if (typeof url === "string" && IMAGE_EXT_RE.test(url)) {
      return true;
    }
    return false;
  }

  function extractInlineImages(html?: string): Array<{ fileName?: string; contentType: string; url: string }> {
    if (!html || typeof html !== "string" || !html.includes("<img")) return [];
    const div = document.createElement("div");
    div.innerHTML = html;
    const imgs: Array<{ fileName?: string; contentType: string; url: string }> = [];
    for (const img of Array.from(div.querySelectorAll("img"))) {
      const src = img.getAttribute("src");
      if (
        !src ||
        src.startsWith("data:image/gif;base64,R0lGOD") ||
        src.startsWith("data:image/svg") ||
        IGNORED_IMAGE_RE.test(src)
      ) {
        continue;
      }
      imgs.push({
        fileName: img.getAttribute("alt") || undefined,
        contentType: "image/*",
        url: src,
      });
    }
    return imgs;
  }

  function extractNodeImages(node: Record<string, unknown>): string[] {
    const urls: string[] = [];
    const seen = new Set<string>();
    const pushUrl = (u?: string, ct?: string, fn?: string) => {
      if (!u || seen.has(u)) return;
      if (!isImageAsset(ct, fn, u)) return;
      seen.add(u);
      urls.push(u);
    };

    if (Array.isArray(node.attachments)) {
      for (const att of node.attachments as Array<Record<string, unknown>>) {
        if (att?.isDeleted) continue;
        pushUrl(
          (att.mappedContentUrl as string) || (att.contentUrl as string),
          att.contentType as string,
          att.fileName as string,
        );
      }
    }

    if (
      node.__typename === "SunshineConversationsFileUpload" ||
      node.__typename === "ChatConversationAttachment"
    ) {
      pushUrl(
        node.url as string,
        node.mimeType as string,
        (node.fileName as string) || (node.filename as string),
      );
    }

    if (node.__typename === "SunshineConversationsCarouselMessage" && Array.isArray(node.items)) {
      for (const item of node.items as Array<Record<string, unknown>>) {
        if (item?.mediaUrl) {
          pushUrl(item.mediaUrl as string, item.mimeType as string, item.title as string);
        }
      }
    }

    for (const inlineImg of extractInlineImages(node.sanitizedHTMLContent as string)) {
      pushUrl(inlineImg.url, inlineImg.contentType, inlineImg.fileName);
    }

    return urls;
  }

  function extractMessageText(node: Record<string, unknown>): string {
    for (const field of ["content", "text", "message", "generatedAnswer", "textFallback"] as const) {
      const val = node[field];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    if (typeof node.sanitizedHTMLContent === "string" && node.sanitizedHTMLContent.trim()) {
      return stripHtml(node.sanitizedHTMLContent);
    }
    const partnerCall = node.partnerCall as { summary?: string; transcript?: string } | undefined;
    if (partnerCall?.transcript || partnerCall?.summary) {
      return [partnerCall.summary, partnerCall.transcript].filter(Boolean).join("\n\n");
    }
    const recording = node.recording as { transcriptionStatus?: { text?: string } } | undefined;
    if (recording?.transcriptionStatus?.text) {
      return recording.transcriptionStatus.text;
    }
    return "";
  }

  const SKIP_TYPES = new Set(["SunshineConversationsMessageStatus", "BrokenConversationEvent"]);

  interface CleanMessage {
    author: string;
    role: "customer" | "agent" | "unknown";
    body: string;
    timestamp?: string;
    isInternal?: boolean;
    imageUrls: string[];
  }

  function cleanEventNode(node: Record<string, unknown> | undefined): CleanMessage | null {
    if (!node || SKIP_TYPES.has(String(node.__typename || ""))) return null;
    const text = extractMessageText(node);
    const imageUrls = extractNodeImages(node);
    if (!text && imageUrls.length === 0) return null;

    const actor = (node.actor || node.author) as
      | { name?: string; email?: string; role?: string }
      | undefined;
    const roleUpper = String(actor?.role || "").toUpperCase();
    const typename = String(node.__typename || "");
    const isInternal =
      node.isPublic === false ||
      node.public === false ||
      /internal|private/i.test(typename);

    const role: CleanMessage["role"] =
      roleUpper === "END_USER" || roleUpper === "END-USER"
        ? "customer"
        : roleUpper === "AGENT" || roleUpper === "ADMIN" || isInternal
          ? "agent"
          : "unknown";

    const author = actor?.name || actor?.email || (isInternal ? "Agent (Internal)" : "Unknown");

    return {
      author,
      role,
      body: (text || "[Image attachment]").slice(0, 3500),
      ...(typeof node.timestamp === "string" ? { timestamp: node.timestamp } : {}),
      ...(isInternal ? { isInternal: true } : {}),
      imageUrls,
    };
  }

  function cleanConvoPayload(
    rawPayload: Record<string, unknown>,
    ticketMeta: Record<string, unknown> | undefined,
  ) {
    const ticket = (rawPayload?.data as { ticket?: Record<string, unknown> })?.ticket;
    const edges =
      ((ticket?.conversationEvents as { edges?: Array<{ node?: Record<string, unknown> }> })?.edges) || [];

    const messages = edges
      .map((edge) => cleanEventNode(edge?.node))
      .filter((m): m is CleanMessage => m !== null)
      .sort((a, b) => {
        if (!a.timestamp || !b.timestamp) return 0;
        return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      });

    return {
      ticketId: String(ticket?.id || ticketMeta?.id || ""),
      subject: (ticketMeta?.subject as string) || (ticketMeta?.raw_subject as string) || undefined,
      status: (ticketMeta?.status as string) || undefined,
      createdAt: (ticketMeta?.created_at as string) || undefined,
      updatedAt: (ticketMeta?.updated_at as string) || undefined,
      tags: Array.isArray(ticketMeta?.tags) ? (ticketMeta.tags as string[]) : [],
      description: (ticket?.description as string) || (ticketMeta?.description as string) || undefined,
      via: ticketMeta?.via as Record<string, unknown> | undefined,
      messages,
    };
  }

  async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    fn: (item: T, index: number) => Promise<R>,
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    let idx = 0;
    async function worker() {
      while (idx < items.length) {
        const current = idx++;
        results[current] = await fn(items[current], current);
      }
    }
    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(limit, items.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  async function getAllUserHistory(currentTicketId: string) {
    const id = String(currentTicketId);
    if (!convoCaptures.has(id) && !latestTemplate) {
      return { ok: false, error: "NO_TEMPLATE" };
    }

    const { requesterId, requester, ticketMeta } = await getRequesterInfo(id);

    let ticketMetaList: Array<Record<string, unknown>> = [];
    if (requesterId) {
      try {
        ticketMetaList = await fetchAllRequestedTickets(requesterId);
      } catch {
        ticketMetaList = [];
      }
    }

    const ticketMap = new Map<string, Record<string, unknown>>();
    for (const t of ticketMetaList) {
      if (t?.id) ticketMap.set(String(t.id), t);
    }
    if (!ticketMap.has(id)) {
      ticketMap.set(id, ticketMeta || { id });
    } else if (ticketMeta) {
      ticketMap.set(id, { ...ticketMap.get(id), ...ticketMeta });
    }

    // Current ticket first, then up to 5 most recent other tickets
    const otherIds = Array.from(ticketMap.keys())
      .filter((tid) => tid !== id)
      .sort((a, b) => Number(b) - Number(a))
      .slice(0, 5);
    const orderedIds = [id, ...otherIds];

    const rawTickets = await mapWithConcurrency(orderedIds, CONCURRENCY, async (tid) => {
      const raw = await getFullConvoForTicket(tid).catch(() => null);
      if (!raw) return null;
      return cleanConvoPayload(raw, ticketMap.get(tid));
    });

    const tickets = rawTickets.filter((t): t is NonNullable<typeof t> => t !== null);
    if (tickets.length === 0) {
      return { ok: false, error: "NO_CONVO_DATA" };
    }

    const currentTicket = tickets.find((t) => t.ticketId === id) || null;
    const allImageUrls: string[] = [];
    const seenImgs = new Set<string>();
    for (const m of currentTicket?.messages || []) {
      for (const u of m.imageUrls) {
        if (!seenImgs.has(u)) {
          seenImgs.add(u);
          allImageUrls.push(u);
        }
      }
    }

    let finalRequester = requester;
    if (finalRequester && (!finalRequester.name || !finalRequester.email)) {
      for (const t of tickets) {
        for (const m of t.messages) {
          if (m.role === "customer" && m.author && m.author !== "Unknown") {
            finalRequester = {
              ...finalRequester,
              name: finalRequester.name || (m.author.includes("@") ? null : m.author),
              email: finalRequester.email || (m.author.includes("@") ? m.author : null),
            };
            break;
          }
        }
        if (finalRequester.name && finalRequester.email) break;
      }
    }

    return {
      ok: true,
      payload: {
        currentTicketId: id,
        requester: finalRequester,
        imageUrls: allImageUrls,
        tickets,
      },
    };
  }

  window.addEventListener("message", async (event: MessageEvent) => {
    if (event.source !== window) return;
    const msg = event.data as { source?: string; type?: string; requestId?: string; ticketId?: string } | null;
    if (!msg || msg.source !== POST_SOURCE || msg.type !== "FETCH_FULL_CONVO_HISTORY") return;

    try {
      const result = await getAllUserHistory(String(msg.ticketId || ""));
      window.postMessage(
        {
          source: POST_SOURCE,
          type: "FETCH_FULL_CONVO_HISTORY_RESULT",
          requestId: msg.requestId,
          ...result,
        },
        "*",
      );
    } catch (err) {
      window.postMessage(
        {
          source: POST_SOURCE,
          type: "FETCH_FULL_CONVO_HISTORY_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : "FETCH_FAILED",
        },
        "*",
      );
    }
  });
})();
