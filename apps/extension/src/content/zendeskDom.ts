import type { ZendeskMessage, ZendeskTicketPayload } from "@express-supports/shared";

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

    messages.push({
      author,
      role: isAgent ? "agent" : "customer",
      body: body.slice(0, 3000),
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
    return messages.slice(-12);
  }

  return [
    {
      author: "Zendesk Workspace",
      role: "unknown",
      body: [sidebarSummary, (root.innerText || "").trim()]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 5500),
    },
  ];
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
  return /avatar|gravatar|emoji|twemoji|zdstatic\.com\/.*\/icons?|shopifycloud\/shopify\/assets\/themes_support\//i.test(
    url,
  );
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
  if (src.startsWith("data:image/")) {
    return src.length <= 800_000 ? src : null;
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
    // CORS or cross-origin redirect; fall back to extension service worker fetch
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
  const combined = `${subject} ${messages.map((m) => m.body).join(" ")}`;
  const orderMatch = combined.match(/#([0-9]{4,8})\b/);

  return {
    ticketId,
    subject: subject || `Zendesk Ticket #${ticketId}`,
    customerEmail,
    customerName: customerName || undefined,
    orderNumberHint: orderMatch ? `#${orderMatch[1]}` : undefined,
    messages,
    images: [],
    ticketUrl: window.location.href,
  };
}

export async function extractZendeskTicket(): Promise<ZendeskTicketPayload | null> {
  const base = extractZendeskTicketSync();
  if (!base) return null;
  const root = getActiveWorkspaceRoot(base.ticketId);
  const images = await extractTicketImages(root);
  return {
    ...base,
    images,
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
