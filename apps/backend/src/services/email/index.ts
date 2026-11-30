import { env } from "../../config/env.js";
import { GmailProvider } from "./gmail.js";
import { OutlookProvider } from "./outlook.js";
import type { EmailProvider } from "./types.js";

export type {
  EmailDraftResult,
  EmailProvider,
  InboundEmail,
  OutboundEmailInput,
} from "./types.js";

export function createEmailProvider(): EmailProvider {
  return env.EMAIL_PROVIDER === "outlook"
    ? new OutlookProvider()
    : new GmailProvider();
}
