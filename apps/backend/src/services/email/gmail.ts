import { google } from "googleapis";
import { env } from "../../config/env.js";
import {
  normalizeRecipients,
  type EmailDraftResult,
  type EmailProvider,
  type InboundEmail,
  type OutboundEmailInput,
} from "./types.js";

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBodyFromPayload(payload: {
  mimeType?: string | null;
  body?: { data?: string | null } | null;
  parts?: Array<unknown> | null;
}): string {
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts && Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      const text = extractBodyFromPayload(
        part as {
          mimeType?: string | null;
          body?: { data?: string | null } | null;
          parts?: Array<unknown> | null;
        },
      );
      if (text) return text;
    }
  }
  if (payload.body?.data) {
    return stripHtml(decodeBase64Url(payload.body.data));
  }
  return "";
}

export class GmailProvider implements EmailProvider {
  readonly name = "gmail" as const;

  isConfigured(): boolean {
    return Boolean(
      env.GMAIL_CLIENT_ID &&
        env.GMAIL_CLIENT_SECRET &&
        env.GMAIL_REFRESH_TOKEN,
    );
  }

  private getGmailClient() {
    if (!this.isConfigured()) {
      throw new Error(
        "Gmail OAuth credentials are missing (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN).",
      );
    }
    const auth = new google.auth.OAuth2(
      env.GMAIL_CLIENT_ID,
      env.GMAIL_CLIENT_SECRET,
    );
    auth.setCredentials({ refresh_token: env.GMAIL_REFRESH_TOKEN });
    return google.gmail({ version: "v1", auth });
  }

  async listUnreadMessages(maxResults = 10): Promise<InboundEmail[]> {
    const gmail = this.getGmailClient();
    const listRes = await gmail.users.messages.list({
      userId: "me",
      q: "is:unread in:inbox",
      maxResults,
    });

    const items = listRes.data.messages ?? [];
    const results: InboundEmail[] = [];

    for (const item of items) {
      if (!item.id) continue;
      const msg = await gmail.users.messages.get({
        userId: "me",
        id: item.id,
        format: "full",
      });

      const headers = msg.data.payload?.headers ?? [];
      const getHeader = (name: string) =>
        headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())
          ?.value ?? "";

      const body = msg.data.payload
        ? extractBodyFromPayload(msg.data.payload)
        : msg.data.snippet ?? "";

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

  private encodeRawMessage(input: OutboundEmailInput): string {
    const fromHeader = env.EMAIL_FROM || env.GMAIL_USER_EMAIL || "me";
    const toList = normalizeRecipients(input.to);
    const ccList = normalizeRecipients(input.cc);
    if (toList.length === 0) {
      throw new Error("At least one recipient is required in 'to'.");
    }

    const rawLines = [
      `From: ${fromHeader}`,
      `To: ${toList.join(", ")}`,
      ...(ccList.length > 0 ? [`Cc: ${ccList.join(", ")}`] : []),
      `Subject: ${input.subject}`,
      "Content-Type: text/plain; charset=UTF-8",
      "",
      input.text,
    ];
    return Buffer.from(rawLines.join("\r\n"), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  async sendEmail(input: OutboundEmailInput): Promise<void> {
    const gmail = this.getGmailClient();
    const encoded = this.encodeRawMessage(input);
    await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: encoded },
    });
  }

  async createDraft(input: OutboundEmailInput): Promise<EmailDraftResult> {
    const gmail = this.getGmailClient();
    const encoded = this.encodeRawMessage(input);
    const res = await gmail.users.drafts.create({
      userId: "me",
      requestBody: {
        message: { raw: encoded },
      },
    });
    const draftId = res.data.id ?? "";
    const messageId = res.data.message?.id ?? "";
    const webUrl = messageId
      ? `https://mail.google.com/mail/u/0/#drafts?compose=${encodeURIComponent(messageId)}`
      : "https://mail.google.com/mail/u/0/#drafts";
    return { id: draftId, webUrl };
  }
}
