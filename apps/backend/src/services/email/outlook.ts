import { parseAttachmentDataUrl } from "@express-supports/shared";
import { env } from "../../config/env.js";
import {
  normalizeRecipients,
  type EmailDraftResult,
  type EmailProvider,
  type InboundEmail,
  type OutboundEmailInput,
} from "./types.js";

/**
 * Drop-in Microsoft Graph (Outlook / Microsoft 365) EmailProvider.
 * Activate later by setting EMAIL_PROVIDER=outlook in .env.
 */
export class OutlookProvider implements EmailProvider {
  readonly name = "outlook" as const;

  isConfigured(): boolean {
    return Boolean(
      env.OUTLOOK_CLIENT_ID &&
        env.OUTLOOK_CLIENT_SECRET &&
        env.OUTLOOK_REFRESH_TOKEN,
    );
  }

  private async getAccessToken(): Promise<string> {
    if (!this.isConfigured()) {
      throw new Error(
        "Outlook OAuth credentials are missing (OUTLOOK_CLIENT_ID / OUTLOOK_CLIENT_SECRET / OUTLOOK_REFRESH_TOKEN).",
      );
    }

    const tokenUrl = `https://login.microsoftonline.com/${env.OUTLOOK_TENANT_ID}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      client_id: env.OUTLOOK_CLIENT_ID,
      client_secret: env.OUTLOOK_CLIENT_SECRET,
      refresh_token: env.OUTLOOK_REFRESH_TOKEN,
      grant_type: "refresh_token",
      scope: "https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.Send offline_access",
    });

    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    if (!res.ok) {
      throw new Error(`Outlook token refresh failed (${res.status}): ${await res.text()}`);
    }

    const json = (await res.json()) as { access_token: string };
    return json.access_token;
  }

  async listUnreadMessages(maxResults = 10): Promise<InboundEmail[]> {
    const token = await this.getAccessToken();
    const url =
      `https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages` +
      `?$filter=isRead eq false&$top=${maxResults}&$select=id,subject,from,receivedDateTime,bodyPreview,body`;

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Outlook Graph list error (${res.status}): ${await res.text()}`);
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
      body: (msg.bodyPreview || msg.body?.content || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 6000),
      receivedAt: msg.receivedDateTime ?? new Date().toISOString(),
    }));
  }

  async sendEmail(input: OutboundEmailInput): Promise<void> {
    const token = await this.getAccessToken();
    const toList = normalizeRecipients(input.to);
    const ccList = normalizeRecipients(input.cc);
    if (toList.length === 0) {
      throw new Error("At least one recipient is required in 'to'.");
    }

    const graphAttachments = (input.attachments ?? [])
      .map(parseAttachmentDataUrl)
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .map((a) => ({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: a.filename,
        contentType: a.mimeType,
        contentBytes: a.base64,
      }));

    const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          subject: input.subject,
          body: { contentType: "Text", content: input.text },
          toRecipients: toList.map((address) => ({ emailAddress: { address } })),
          ...(ccList.length > 0
            ? {
                ccRecipients: ccList.map((address) => ({
                  emailAddress: { address },
                })),
              }
            : {}),
          ...(graphAttachments.length > 0 ? { attachments: graphAttachments } : {}),
        },
        saveToSentItems: true,
      }),
    });

    if (!res.ok) {
      throw new Error(`Outlook Graph sendMail error (${res.status}): ${await res.text()}`);
    }
  }

  async createDraft(input: OutboundEmailInput): Promise<EmailDraftResult> {
    const token = await this.getAccessToken();
    const toList = normalizeRecipients(input.to);
    const ccList = normalizeRecipients(input.cc);
    if (toList.length === 0) {
      throw new Error("At least one recipient is required in 'to'.");
    }

    const graphAttachments = (input.attachments ?? [])
      .map(parseAttachmentDataUrl)
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .map((a) => ({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: a.filename,
        contentType: a.mimeType,
        contentBytes: a.base64,
      }));

    const res = await fetch("https://graph.microsoft.com/v1.0/me/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        subject: input.subject,
        body: { contentType: "Text", content: input.text },
        toRecipients: toList.map((address) => ({ emailAddress: { address } })),
        ...(ccList.length > 0
          ? {
              ccRecipients: ccList.map((address) => ({
                emailAddress: { address },
              })),
            }
          : {}),
        ...(graphAttachments.length > 0 ? { attachments: graphAttachments } : {}),
      }),
    });

    if (!res.ok) {
      throw new Error(`Outlook Graph createDraft error (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as { id?: string; webLink?: string };
    return {
      id: data.id ?? "",
      webUrl: data.webLink ?? null,
    };
  }
}
