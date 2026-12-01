import type { EmailAttachment } from "@express-supports/shared";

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

export function normalizeRecipients(value?: string | string[]): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : value.split(/[;,]+/);
  return list.map((item) => item.trim()).filter(Boolean);
}

export interface EmailDraftResult {
  id: string;
  webUrl: string | null;
}

export interface EmailProvider {
  readonly name: "gmail" | "outlook";
  isConfigured(): boolean;
  listUnreadMessages(maxResults?: number): Promise<InboundEmail[]>;
  sendEmail(input: OutboundEmailInput): Promise<void>;
  createDraft(input: OutboundEmailInput): Promise<EmailDraftResult>;
}
