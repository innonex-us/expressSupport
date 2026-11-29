export interface InboundEmail {
  id: string;
  sender: string;
  subject: string;
  body: string;
  receivedAt: string;
}

export interface OutboundEmailInput {
  to: string;
  subject: string;
  text: string;
}

export interface EmailProvider {
  readonly name: "gmail" | "outlook";
  isConfigured(): boolean;
  listUnreadMessages(maxResults?: number): Promise<InboundEmail[]>;
  sendEmail(input: OutboundEmailInput): Promise<void>;
}
