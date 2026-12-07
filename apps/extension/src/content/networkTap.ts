/**
 * Passive MAIN-world network tap for Zendesk Agent Workspace.
 * Mirrors the exact JSON payloads Zendesk already loads in Chrome's Network tab
 * (tickets, comments, Lotus conversations, audits, side conversations, user
 * requested tickets, interaction history events, and GraphQL responses) without
 * blocking or modifying any request.
 */
(() => {
  const EVENT_DATA = "__EXPRESS_SUPPORTS_ZD_NET__";
  const EVENT_SYNC_REQ = "__EXPRESS_SUPPORTS_ZD_NET_SYNC__";
  const MAX_RECORDS = 40;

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

  const win = window as unknown as {
    __esZdNetInstalled?: boolean;
    __esZdNetRecords?: NetRecord[];
  };

  if (win.__esZdNetInstalled) return;
  win.__esZdNetInstalled = true;
  win.__esZdNetRecords = [];

  function classifyUrl(rawUrl: string): Omit<NetRecord, "capturedAt" | "payload"> | null {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return null;
    }
    if (parsed.origin !== window.location.origin) return null;
    const p = parsed.pathname;

    // 1) Ticket detail: /api/v2/tickets/6109 or /api/v2/tickets/6109.json
    let m = p.match(/^\/api\/v2\/tickets\/(\d+)(?:\.json)?$/i);
    if (m) return { kind: "ticket", url: parsed.href, ticketId: m[1] };

    // 2) Ticket comments: /api/v2/tickets/6109/comments(.json)
    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/comments(?:\.json)?$/i);
    if (m) return { kind: "comments", url: parsed.href, ticketId: m[1] };

    // 3) Lotus conversations: /api/lotus/tickets/6109/conversations(.json)
    m = p.match(/^\/api\/lotus\/tickets\/(\d+)\/conversations(?:\.json)?$/i);
    if (m) return { kind: "lotus_conversations", url: parsed.href, ticketId: m[1] };

    // 4) Ticket audits: /api/v2/tickets/6109/audits(.json)
    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/audits(?:\.json)?$/i);
    if (m) return { kind: "audits", url: parsed.href, ticketId: m[1] };

    // 5) Side conversations list
    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/side_conversations(?:\.json)?$/i);
    if (m) return { kind: "side_conversations", url: parsed.href, ticketId: m[1] };

    // 6) Side conversation events
    m = p.match(/^\/api\/v2\/tickets\/(\d+)\/side_conversations\/([^/]+)\/events(?:\.json)?$/i);
    if (m) {
      return {
        kind: "side_conversation_events",
        url: parsed.href,
        ticketId: m[1],
        sideConvId: m[2],
      };
    }

    // 7) Requester's previous tickets: /api/v2/users/123/tickets/requested(.json) or /tickets/ccd
    m = p.match(/^\/api\/v2\/users\/(\d+)\/tickets(?:\/(?:requested|ccd|assigned))?(?:\.json)?$/i);
    if (m) return { kind: "user_tickets", url: parsed.href, userId: m[1] };

    // 8) Customer interaction history events: /api/v2/users/123/events or /api/sunshine/events
    m = p.match(/^\/api\/v2\/users\/(\d+)\/events(?:\.json)?$/i);
    if (m) return { kind: "user_events", url: parsed.href, userId: m[1] };

    // 9) GraphQL customer context / interaction history
    if (/\/graphql$/i.test(p)) {
      return { kind: "graphql", url: parsed.href };
    }

    return null;
  }

  function recordAndEmit(meta: Omit<NetRecord, "capturedAt" | "payload">, payload: unknown) {
    if (!payload || typeof payload !== "object") return;

    // For GraphQL, only keep responses relevant to tickets / conversations / interaction history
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
    // Replace older entry of same kind + entity to keep cache compact and fresh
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

  // Allow isolated content script to request replay of already-captured network records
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

  // 1. Hook window.fetch passively
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function patchedFetch(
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
      const promise = origFetch.apply(this, [input, init]);

      if (meta) {
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            const ct = res.headers.get("content-type") || "";
            if (!ct.includes("json")) return;
            return res
              .clone()
              .json()
              .then((data) => recordAndEmit(meta, data))
              .catch(() => undefined);
          })
          .catch(() => undefined);
      }
      return promise;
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
})();
