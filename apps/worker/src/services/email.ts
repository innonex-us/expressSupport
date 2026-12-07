import { connect } from "cloudflare:sockets";
import {
  parseAttachmentDataUrl,
  type EmailAttachment,
} from "@express-supports/shared";
import type { WorkerRuntimeConfig } from "../config.js";

export interface InboundEmail {
  id: string;
  sender: string;
  subject: string;
  body: string;
  receivedAt: string;
}

export interface OutboundEmailInput {
  to: string | string[];
  cc?: string | string[];
  subject: string;
  text: string;
  attachments?: EmailAttachment[];
}

export interface EmailDraftResult {
  id: string;
  webUrl: string | null;
}

function normalizeRecipients(value?: string | string[]): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : value.split(/[;,]+/);
  return list.map((item) => item.trim()).filter(Boolean);
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function toBase64Url(input: string): string {
  return utf8ToBase64(input)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function extractGmailBody(payload: {
  mimeType?: string | null;
  body?: { data?: string | null } | null;
  parts?: Array<unknown> | null;
}): string {
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts && Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      const text = extractGmailBody(part as typeof payload);
      if (text) return text;
    }
  }
  if (payload.body?.data) {
    return stripHtml(decodeBase64Url(payload.body.data));
  }
  return "";
}

/**
 * Minimal line-oriented TLS socket helper for SMTP (465) & IMAP (993) on Cloudflare Workers.
 */
class TlsLineSession {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private decoder = new TextDecoder();
  private encoder = new TextEncoder();
  private buffer = "";

  constructor(private readonly socket: ReturnType<typeof connect>) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  async readUntil(predicate: (buf: string) => boolean): Promise<string> {
    while (!predicate(this.buffer)) {
      const { value, done } = await this.reader.read();
      if (done) break;
      this.buffer += this.decoder.decode(value, { stream: true });
    }
    const out = this.buffer;
    this.buffer = "";
    return out;
  }

  async writeRaw(data: string | Uint8Array): Promise<void> {
    const bytes = typeof data === "string" ? this.encoder.encode(data) : data;
    await this.writer.write(bytes);
  }

  async close(): Promise<void> {
    try {
      this.reader.releaseLock();
      this.writer.releaseLock();
      await this.socket.close();
    } catch {
      // ignore close errors
    }
  }
}

export class WorkerEmailService {
  readonly name: "gmail" | "outlook";

  constructor(private readonly cfg: WorkerRuntimeConfig) {
    this.name = cfg.emailProvider;
  }

  private hasGmailAppPassword(): boolean {
    return Boolean(
      this.cfg.gmailAppPassword &&
        (this.cfg.gmailUserEmail || this.cfg.emailFrom),
    );
  }

  private hasGmailOAuth(): boolean {
    return Boolean(
      this.cfg.gmailClientId &&
        this.cfg.gmailClientSecret &&
        this.cfg.gmailRefreshToken,
    );
  }

  private hasOutlookOAuth(): boolean {
    return Boolean(
      this.cfg.outlookClientId &&
        this.cfg.outlookClientSecret &&
        this.cfg.outlookRefreshToken,
    );
  }

  isConfigured(): boolean {
    return this.name === "outlook"
      ? this.hasOutlookOAuth()
      : this.hasGmailAppPassword() || this.hasGmailOAuth();
  }

  private wrapBase64(b64: string): string {
    return b64.replace(/(.{76})/g, "$1\r\n");
  }

  private buildRawMime(input: OutboundEmailInput): {
    mime: string;
    from: string;
    recipients: string[];
  } {
    const from = (this.cfg.emailFrom || this.cfg.gmailUserEmail || "").trim();
    const toList = normalizeRecipients(input.to);
    const ccList = normalizeRecipients(input.cc);
    if (toList.length === 0) {
      throw new Error("At least one recipient is required in 'to'.");
    }

    const parsedAttachments = (input.attachments ?? [])
      .map(parseAttachmentDataUrl)
      .filter((a): a is NonNullable<typeof a> => a !== null);

    const headers = [
      `From: ${from}`,
      `To: ${toList.join(", ")}`,
      ...(ccList.length > 0 ? [`Cc: ${ccList.join(", ")}`] : []),
      `Subject: ${input.subject}`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
    ];

    if (parsedAttachments.length === 0) {
      return {
        mime: [
          ...headers,
          "Content-Type: text/plain; charset=UTF-8",
          "Content-Transfer-Encoding: base64",
          "",
          this.wrapBase64(utf8ToBase64(input.text)),
        ].join("\r\n"),
        from,
        recipients: [...toList, ...ccList],
      };
    }

    const boundary = `es_mime_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const lines: string[] = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      this.wrapBase64(utf8ToBase64(input.text)),
    ];

    for (const att of parsedAttachments) {
      lines.push(
        `--${boundary}`,
        `Content-Type: ${att.mimeType}; name="${att.filename}"`,
        `Content-Disposition: attachment; filename="${att.filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        this.wrapBase64(att.base64),
      );
    }
    lines.push(`--${boundary}--`, "");

    return {
      mime: lines.join("\r\n"),
      from,
      recipients: [...toList, ...ccList],
    };
  }

  private async getGmailAccessToken(): Promise<string> {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.cfg.gmailClientId,
        client_secret: this.cfg.gmailClientSecret,
        refresh_token: this.cfg.gmailRefreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) {
      throw new Error(`Gmail OAuth refresh failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { access_token: string };
    return json.access_token;
  }

  private async getOutlookAccessToken(): Promise<string> {
    const res = await fetch(
      `https://login.microsoftonline.com/${this.cfg.outlookTenantId}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.cfg.outlookClientId,
          client_secret: this.cfg.outlookClientSecret,
          refresh_token: this.cfg.outlookRefreshToken,
          grant_type: "refresh_token",
          scope:
            "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.Send offline_access",
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`Outlook token refresh failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { access_token: string };
    return json.access_token;
  }

  private async sendViaGmailSmtp(input: OutboundEmailInput): Promise<void> {
    const { mime, from, recipients } = this.buildRawMime(input);
    const user = (this.cfg.gmailUserEmail || from).trim();
    const socket = connect(
      { hostname: "smtp.gmail.com", port: 465 },
      { secureTransport: "on", allowHalfOpen: false },
    );
    const session = new TlsLineSession(socket);

    const readSmtpResp = async (expectedPrefix: string) => {
      const resp = await session.readUntil((b) => /(?:^|\r\n)\d{3} [^\r\n]*\r\n$/.test(b));
      if (!resp.trimStart().startsWith(expectedPrefix)) {
        throw new Error(`SMTP unexpected response (expected ${expectedPrefix}): ${resp.trim()}`);
      }
    };

    try {
      await readSmtpResp("220");
      await session.writeRaw("EHLO express-supports.workers.dev\r\n");
      await readSmtpResp("250");

      const authPlain = utf8ToBase64(`\u0000${user}\u0000${this.cfg.gmailAppPassword}`);
      await session.writeRaw(`AUTH PLAIN ${authPlain}\r\n`);
      await readSmtpResp("235");

      await session.writeRaw(`MAIL FROM:<${from}>\r\n`);
      await readSmtpResp("250");

      for (const rcpt of recipients) {
        await session.writeRaw(`RCPT TO:<${rcpt}>\r\n`);
        await readSmtpResp("250");
      }

      await session.writeRaw("DATA\r\n");
      await readSmtpResp("354");

      const dotStuffed = mime.replace(/\r\n\./g, "\r\n..");
      await session.writeRaw(`${dotStuffed}\r\n.\r\n`);
      await readSmtpResp("250");

      await session.writeRaw("QUIT\r\n");
    } finally {
      await session.close();
    }
  }

  private async createDraftViaGmailImap(input: OutboundEmailInput): Promise<EmailDraftResult> {
    const { mime, from } = this.buildRawMime(input);
    const mimeBytes = new TextEncoder().encode(mime);
    const user = (this.cfg.gmailUserEmail || from).trim();
    const socket = connect(
      { hostname: "imap.gmail.com", port: 993 },
      { secureTransport: "on", allowHalfOpen: false },
    );
    const session = new TlsLineSession(socket);

    try {
      await session.readUntil((b) => b.includes("\r\n"));

      const escapedUser = user.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const escapedPass = this.cfg.gmailAppPassword.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      await session.writeRaw(`A1 LOGIN "${escapedUser}" "${escapedPass}"\r\n`);
      const loginResp = await session.readUntil((b) => /(?:^|\r\n)A1 (?:OK|NO|BAD) [^\r\n]*\r\n/.test(b));
      if (!/(?:^|\r\n)A1 OK/.test(loginResp)) {
        throw new Error(`IMAP LOGIN failed: ${loginResp.trim()}`);
      }

      await session.writeRaw(`A2 APPEND "[Gmail]/Drafts" (\\Draft) {${mimeBytes.byteLength}}\r\n`);
      const contResp = await session.readUntil((b) => b.includes("+") && b.includes("\r\n"));
      if (!contResp.trimStart().startsWith("+")) {
        throw new Error(`IMAP APPEND continuation failed: ${contResp.trim()}`);
      }

      await session.writeRaw(mimeBytes);
      await session.writeRaw("\r\n");
      const appendResp = await session.readUntil((b) => /(?:^|\r\n)A2 (?:OK|NO|BAD) [^\r\n]*\r\n/.test(b));
      if (!/(?:^|\r\n)A2 OK/.test(appendResp)) {
        throw new Error(`IMAP APPEND failed: ${appendResp.trim()}`);
      }

      await session.writeRaw("A3 LOGOUT\r\n");
      return {
        id: `imap-draft-${Date.now()}`,
        webUrl: "https://mail.google.com/mail/u/0/#drafts",
      };
    } finally {
      await session.close();
    }
  }

  async sendEmail(input: OutboundEmailInput): Promise<void> {
    if (this.name === "outlook") {
      const token = await this.getOutlookAccessToken();
      const toList = normalizeRecipients(input.to);
      const ccList = normalizeRecipients(input.cc);
      const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            subject: input.subject,
            body: { contentType: "Text", content: input.text },
            toRecipients: toList.map((address) => ({ emailAddress: { address } })),
            ...(ccList.length > 0
              ? { ccRecipients: ccList.map((address) => ({ emailAddress: { address } })) }
              : {}),
          },
          saveToSentItems: true,
        }),
      });
      if (!res.ok) {
        throw new Error(`Outlook sendMail error (${res.status}): ${await res.text()}`);
      }
      return;
    }

    if (this.hasGmailAppPassword()) {
      try {
        await this.sendViaGmailSmtp(input);
        return;
      } catch (err) {
        if (!this.hasGmailOAuth()) throw err;
      }
    }

    const token = await this.getGmailAccessToken();
    const { mime } = this.buildRawMime(input);
    const res = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ raw: toBase64Url(mime) }),
      },
    );
    if (!res.ok) {
      throw new Error(`Gmail API send error (${res.status}): ${await res.text()}`);
    }
  }

  async createDraft(input: OutboundEmailInput): Promise<EmailDraftResult> {
    if (this.name === "outlook") {
      const token = await this.getOutlookAccessToken();
      const toList = normalizeRecipients(input.to);
      const ccList = normalizeRecipients(input.cc);
      const res = await fetch("https://graph.microsoft.com/v1.0/me/messages", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          subject: input.subject,
          body: { contentType: "Text", content: input.text },
          toRecipients: toList.map((address) => ({ emailAddress: { address } })),
          ...(ccList.length > 0
            ? { ccRecipients: ccList.map((address) => ({ emailAddress: { address } })) }
            : {}),
        }),
      });
      if (!res.ok) {
        throw new Error(`Outlook createDraft error (${res.status}): ${await res.text()}`);
      }
      const data = (await res.json()) as { id?: string; webLink?: string };
      return { id: data.id ?? "", webUrl: data.webLink ?? null };
    }

    if (this.hasGmailAppPassword()) {
      try {
        return await this.createDraftViaGmailImap(input);
      } catch (err) {
        if (!this.hasGmailOAuth()) throw err;
      }
    }

    const token = await this.getGmailAccessToken();
    const { mime } = this.buildRawMime(input);
    const res = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { raw: toBase64Url(mime) } }),
      },
    );
    if (!res.ok) {
      throw new Error(`Gmail API createDraft error (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { id?: string; message?: { id?: string } };
    const msgId = data.message?.id;
    return {
      id: data.id ?? "",
      webUrl: msgId
        ? `https://mail.google.com/mail/u/0/#drafts?compose=${encodeURIComponent(msgId)}`
        : "https://mail.google.com/mail/u/0/#drafts",
    };
  }

  async listUnreadMessages(maxResults = 10): Promise<InboundEmail[]> {
    if (this.name === "outlook") {
      const token = await this.getOutlookAccessToken();
      const url =
        `https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages` +
        `?$filter=isRead eq false&$top=${maxResults}&$select=id,subject,from,receivedDateTime,bodyPreview,body`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        throw new Error(`Outlook list error (${res.status}): ${await res.text()}`);
      }
      const data = (await res.json()) as {
        value?: Array<{
          id: string;
          subject?: string;
          receivedDateTime?: string;
          bodyPreview?: string;
          body?: { content?: string };
          from?: { emailAddress?: { name?: string; address?: string } };
        }>;
      };
      return (data.value ?? []).map((msg) => ({
        id: msg.id,
        sender: msg.from?.emailAddress?.address ?? msg.from?.emailAddress?.name ?? "",
        subject: msg.subject ?? "(No Subject)",
        body: stripHtml(msg.bodyPreview || msg.body?.content || "").slice(0, 6000),
        receivedAt: msg.receivedDateTime ?? new Date().toISOString(),
      }));
    }

    if (!this.hasGmailOAuth()) {
      return [];
    }

    const token = await this.getGmailAccessToken();
    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent("is:unread in:inbox")}&maxResults=${maxResults}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!listRes.ok) {
      throw new Error(`Gmail listUnread error (${listRes.status}): ${await listRes.text()}`);
    }
    const listJson = (await listRes.json()) as { messages?: Array<{ id: string }> };
    const results: InboundEmail[] = [];

    for (const item of listJson.messages ?? []) {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=full`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!msgRes.ok) continue;
      const msgJson = (await msgRes.json()) as {
        snippet?: string;
        payload?: {
          headers?: Array<{ name?: string; value?: string }>;
          mimeType?: string;
          body?: { data?: string };
          parts?: Array<unknown>;
        };
      };
      const headers = msgJson.payload?.headers ?? [];
      const getHeader = (n: string) =>
        headers.find((h) => h.name?.toLowerCase() === n.toLowerCase())?.value ?? "";
      const body = msgJson.payload
        ? extractGmailBody(msgJson.payload)
        : msgJson.snippet ?? "";

      results.push({
        id: item.id,
        sender: getHeader("From"),
        subject: getHeader("Subject") || "(No Subject)",
        body: body.slice(0, 6000),
        receivedAt: getHeader("Date") || new Date().toISOString(),
      });
    }
    return results;
  }
}
