import { parseAttachmentDataUrl } from "@express-supports/shared";
import { google } from "googleapis";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { env } from "../../config/env.js";
import {
  normalizeRecipients,
  type EmailDraftResult,
  type EmailProvider,
  type InboundEmail,
  type OutboundEmailInput,
} from "./types.js";

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

function encodeMimeSubject(subject: string): string {
  return /^[\x20-\x7E]*$/.test(subject)
    ? subject
    : `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
}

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

  private getAppPasswordUser(): string {
    return (env.GMAIL_USER_EMAIL || env.EMAIL_FROM || "").trim();
  }

  private hasAppPassword(): boolean {
    return Boolean(env.GMAIL_APP_PASSWORD && this.getAppPasswordUser());
  }

  private hasOAuth(): boolean {
    return Boolean(
      env.GMAIL_CLIENT_ID &&
        env.GMAIL_CLIENT_SECRET &&
        env.GMAIL_REFRESH_TOKEN,
    );
  }

  isConfigured(): boolean {
    return this.hasAppPassword() || this.hasOAuth();
  }

  private getGmailClient() {
    if (!this.hasOAuth()) {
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

  private createImapClient(): ImapFlow {
    return new ImapFlow({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: {
        user: this.getAppPasswordUser(),
        pass: env.GMAIL_APP_PASSWORD,
      },
      logger: false,
    });
  }

  private buildRawMime(input: OutboundEmailInput): string {
    const fromHeader = env.EMAIL_FROM || env.GMAIL_USER_EMAIL || "me";
    const toList = normalizeRecipients(input.to);
    const ccList = normalizeRecipients(input.cc);
    if (toList.length === 0) {
      throw new Error("At least one recipient is required in 'to'.");
    }

    const parsedAttachments = (input.attachments ?? [])
      .map(parseAttachmentDataUrl)
      .filter((a): a is NonNullable<typeof a> => a !== null);

    const headers = [
      `From: ${fromHeader}`,
      `To: ${toList.join(", ")}`,
      ...(ccList.length > 0 ? [`Cc: ${ccList.join(", ")}`] : []),
      `Subject: ${encodeMimeSubject(input.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      "MIME-Version: 1.0",
    ];

    if (parsedAttachments.length === 0) {
      return [
        ...headers,
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(Buffer.from(input.text, "utf8").toString("base64")),
      ].join("\r\n");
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
      wrapBase64(Buffer.from(input.text, "utf8").toString("base64")),
    ];

    for (const att of parsedAttachments) {
      lines.push(
        `--${boundary}`,
        `Content-Type: ${att.mimeType}; name="${att.filename}"`,
        `Content-Disposition: attachment; filename="${att.filename}"`,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(att.base64),
      );
    }

    lines.push(`--${boundary}--`, "");
    return lines.join("\r\n");
  }

  private encodeRawMessage(input: OutboundEmailInput): string {
    return Buffer.from(this.buildRawMime(input), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  private async listUnreadViaImap(maxResults: number): Promise<InboundEmail[]> {
    const client = this.createImapClient();
    await client.connect();
    try {
      const lock = await client.getMailboxLock("INBOX");
      try {
        const uids = await client.search({ seen: false }, { uid: true });
        if (!uids || uids.length === 0) {
          return [];
        }
        const recentUids = uids.slice(-maxResults).reverse();
        const results: InboundEmail[] = [];

        for await (const msg of client.fetch(
          recentUids,
          { uid: true, envelope: true, source: true },
          { uid: true },
        )) {
          const fromAddr = msg.envelope?.from?.[0];
          const sender = fromAddr?.name
            ? `${fromAddr.name} <${fromAddr.address ?? ""}>`
            : fromAddr?.address ?? "";
          const rawSource = msg.source ? msg.source.toString("utf8") : "";
          const splitIdx = rawSource.indexOf("\r\n\r\n");
          const rawBody = splitIdx !== -1 ? rawSource.slice(splitIdx + 4) : rawSource;
          const cleanBody = stripHtml(rawBody).slice(0, 6000);

          results.push({
            id: String(msg.uid),
            sender,
            subject: msg.envelope?.subject || "(No Subject)",
            body: cleanBody,
            receivedAt:
              msg.envelope?.date instanceof Date
                ? msg.envelope.date.toISOString()
                : new Date().toISOString(),
          });
        }
        return results;
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async listUnreadMessages(maxResults = 10): Promise<InboundEmail[]> {
    if (this.hasAppPassword()) {
      return this.listUnreadViaImap(maxResults);
    }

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

  async sendEmail(input: OutboundEmailInput): Promise<void> {
    if (this.hasAppPassword()) {
      const toList = normalizeRecipients(input.to);
      const ccList = normalizeRecipients(input.cc);
      if (toList.length === 0) {
        throw new Error("At least one recipient is required in 'to'.");
      }
      const user = this.getAppPasswordUser();
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: {
          user,
          pass: env.GMAIL_APP_PASSWORD,
        },
      });
      const parsedAttachments = (input.attachments ?? [])
        .map(parseAttachmentDataUrl)
        .filter((a): a is NonNullable<typeof a> => a !== null);

      await transporter.sendMail({
        from: env.EMAIL_FROM || user,
        to: toList.join(", "),
        ...(ccList.length > 0 ? { cc: ccList.join(", ") } : {}),
        subject: input.subject,
        text: input.text,
        ...(parsedAttachments.length > 0
          ? {
              attachments: parsedAttachments.map((a) => ({
                filename: a.filename,
                content: Buffer.from(a.base64, "base64"),
                contentType: a.mimeType,
              })),
            }
          : {}),
      });
      return;
    }

    const gmail = this.getGmailClient();
    const encoded = this.encodeRawMessage(input);
    await gmail.users.messages.send({
      userId: "me",
      requestBody: { raw: encoded },
    });
  }

  async createDraft(input: OutboundEmailInput): Promise<EmailDraftResult> {
    if (this.hasAppPassword()) {
      const rawMime = this.buildRawMime(input);
      const client = this.createImapClient();
      await client.connect();
      try {
        const mailboxes = await client.list();
        const draftsBox =
          mailboxes.find((m) => m.specialUse === "\\Drafts")?.path ??
          "[Gmail]/Drafts";
        const appended = await client.append(
          draftsBox,
          rawMime,
          ["\\Draft"],
          new Date(),
        );
        const uid =
          appended && typeof appended === "object" && "uid" in appended && appended.uid
            ? String(appended.uid)
            : String(Date.now());
        return {
          id: `imap-draft-${uid}`,
          webUrl: "https://mail.google.com/mail/u/0/#drafts",
        };
      } finally {
        await client.logout().catch(() => undefined);
      }
    }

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
