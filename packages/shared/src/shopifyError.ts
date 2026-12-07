export type ShopifyErrorCode =
  | "SHOPIFY_INVALID_GRANT"
  | "SHOPIFY_UNAUTHORIZED"
  | "SHOPIFY_NOT_CONFIGURED"
  | "SHOPIFY_RATE_LIMITED"
  | "SHOPIFY_API_ERROR";

export interface ShopifyErrorInfo {
  code: ShopifyErrorCode;
  message: string;
  reauthRequired: boolean;
  status: number | null;
  requestId: string | null;
}

export interface ParsedShopifyHttpError {
  code: ShopifyErrorCode;
  status: number;
  oauthError: string | null;
  detail: string;
  requestId: string | null;
  reauthRequired: boolean;
}

export class ShopifyError extends Error {
  readonly code: ShopifyErrorCode;
  readonly status: number | null;
  readonly reauthRequired: boolean;
  readonly oauthError: string | null;
  readonly requestId: string | null;

  constructor(opts: {
    code: ShopifyErrorCode;
    message: string;
    status?: number | null;
    reauthRequired?: boolean;
    oauthError?: string | null;
    requestId?: string | null;
  }) {
    super(opts.message);
    this.name = "ShopifyError";
    this.code = opts.code;
    this.status = opts.status ?? null;
    this.reauthRequired = Boolean(opts.reauthRequired);
    this.oauthError = opts.oauthError ?? null;
    this.requestId = opts.requestId ?? null;
  }

  toInfo(): ShopifyErrorInfo {
    return {
      code: this.code,
      message: this.message,
      reauthRequired: this.reauthRequired,
      status: this.status,
      requestId: this.requestId,
    };
  }
}

export function isShopifyError(err: unknown): err is ShopifyError {
  return (
    err instanceof ShopifyError ||
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: unknown }).name === "ShopifyError" &&
      "code" in err)
  );
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

function stripHtmlBlocks(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function extractHtmlErrorParts(html: string): {
  title: string | null;
  description: string | null;
  requestId: string | null;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtmlBlocks(titleMatch[1]) || null : null;

  const requestIdMatch = html.match(/Request\s*ID:\s*([A-Za-z0-9-]+)/i);
  const requestId = requestIdMatch ? requestIdMatch[1].trim() : null;

  // Shopify OAuth error pages put the specific cause inside .content--desc after "What happened?"
  const whatHappenedMatch = html.match(
    /What happened\?[\s\S]*?<div[^>]*class=["'][^"']*content--desc[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
  );
  let description = whatHappenedMatch
    ? stripHtmlBlocks(whatHappenedMatch[1]) || null
    : null;

  if (!description) {
    const oauthInlineMatch = html.match(/Oauth\s+error\s+[a-z0-9_]+(?:\s*:[^<\n]+)?/i);
    if (oauthInlineMatch) {
      description = decodeHtmlEntities(oauthInlineMatch[0]).replace(/\s+/g, " ").trim();
    }
  }

  return { title, description, requestId };
}

/**
 * Strips raw HTML pages (CSS/SVG/markup) from upstream error strings so logs
 * and UI banners always stay concise and readable.
 */
export function sanitizeErrorText(raw: string, fallback = "Unexpected error"): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  const looksLikeHtml =
    /<!doctype\s+html|<html\b|<head\b|<body\b|<style\b|<svg\b/i.test(trimmed);

  if (!looksLikeHtml) {
    return trimmed.length > 360 ? `${trimmed.slice(0, 357)}...` : trimmed;
  }

  // Preserve any prefix before the HTML document (e.g. "Shopify OAuth token refresh failed (401):")
  const htmlStart = trimmed.search(/<!doctype\s+html|<html\b/i);
  const prefix = htmlStart > 0 ? trimmed.slice(0, htmlStart).replace(/[:\s-]+$/, "").trim() : "";
  const htmlPart = htmlStart >= 0 ? trimmed.slice(htmlStart) : trimmed;

  const { title, description } = extractHtmlErrorParts(htmlPart);
  const summary = description || title || stripHtmlBlocks(htmlPart).slice(0, 180) || fallback;

  const combined = prefix && !summary.toLowerCase().includes(prefix.toLowerCase())
    ? `${prefix}: ${summary}`
    : summary;

  return combined.length > 360 ? `${combined.slice(0, 357)}...` : combined;
}

export function parseShopifyHttpError(
  status: number,
  rawBody: string,
  headerRequestId?: string | null,
): ParsedShopifyHttpError {
  const trimmed = rawBody.trim();
  let oauthError: string | null = null;
  let detail = "";
  let requestId: string | null = headerRequestId?.trim() || null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: unknown;
        error_description?: unknown;
        errors?: unknown;
        message?: unknown;
      };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        oauthError = parsed.error.trim();
      }
      if (typeof parsed.error_description === "string" && parsed.error_description.trim()) {
        detail = parsed.error_description.trim();
      } else if (typeof parsed.errors === "string" && parsed.errors.trim()) {
        detail = parsed.errors.trim();
      } else if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        detail = parsed.errors
          .map((e) =>
            typeof e === "string"
              ? e
              : typeof e === "object" && e !== null && "message" in e
                ? String((e as { message: unknown }).message)
                : "",
          )
          .filter(Boolean)
          .join("; ");
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        detail = parsed.message.trim();
      } else if (oauthError) {
        detail = oauthError;
      }
    } catch {
      // fall through to HTML / plain text handling
    }
  }

  if (!detail && /<!doctype\s+html|<html\b|<head\b|<body\b/i.test(trimmed)) {
    const parts = extractHtmlErrorParts(trimmed);
    if (!requestId && parts.requestId) {
      requestId = parts.requestId;
    }
    detail = parts.description || parts.title || `HTTP ${status}`;
  }

  if (!detail) {
    detail = sanitizeErrorText(trimmed, `HTTP ${status}`);
  }

  if (!oauthError) {
    const oauthMatch = detail.match(/oauth\s+error\s+([a-z0-9_]+)/i);
    if (oauthMatch) {
      oauthError = oauthMatch[1].toLowerCase();
    } else if (/invalid_grant/i.test(detail)) {
      oauthError = "invalid_grant";
    } else if (/invalid_token/i.test(detail)) {
      oauthError = "invalid_token";
    }
  }

  const isInvalidGrant =
    oauthError === "invalid_grant" ||
    /invalid_grant|active\s+refresh_token|refresh_token.*invalid|refresh_token.*expired/i.test(
      detail,
    );

  if (isInvalidGrant) {
    return {
      code: "SHOPIFY_INVALID_GRANT",
      status,
      oauthError: oauthError || "invalid_grant",
      detail,
      requestId,
      reauthRequired: true,
    };
  }

  if (status === 401 || status === 403 || oauthError === "invalid_token") {
    return {
      code: "SHOPIFY_UNAUTHORIZED",
      status,
      oauthError,
      detail,
      requestId,
      reauthRequired: true,
    };
  }

  if (status === 429) {
    return {
      code: "SHOPIFY_RATE_LIMITED",
      status,
      oauthError,
      detail,
      requestId,
      reauthRequired: false,
    };
  }

  return {
    code: "SHOPIFY_API_ERROR",
    status,
    oauthError,
    detail,
    requestId,
    reauthRequired: false,
  };
}
