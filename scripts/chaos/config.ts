/**
 * Shared configuration and manifest types for the multi-server SuiteMail chaos harness.
 */

export type ProviderKind = "gmail" | "imap" | "proton" | "ews" | "msgraph";

export interface MailboxSpec {
  accountId: string;
  providerKind: ProviderKind;
  /** Value stored in SuiteMail `accounts.provider` column. */
  dbProvider: "gmail_api" | "imap" | "ews" | "msgraph";
  email: string;
  displayName: string;
  /** Bearer token (Gmail, EWS, Graph) or password (IMAP, Proton). */
  secret: string;
  /** Expected initial message count seeded into this mailbox. */
  seededMessages: number;
}

export interface ChaosEndpoints {
  gmailUrl: string;
  imapHost: string;
  imapPort: number;
  imapSmtpPort: number;
  protonHost: string;
  protonPort: number;
  protonSmtpPort: number;
  ewsUrl: string;
  graphUrl: string;
  adminUrl: string;
}

export interface ChaosManifest {
  seed: number;
  endpoints: ChaosEndpoints;
  mailboxes: MailboxSpec[];
}

export interface AttackEvent {
  timestamp: string;
  wave: string;
  target: string;
  action: string;
  ok: boolean;
  detail?: string;
}

export interface BreakageFinding {
  severity: "fatal" | "error" | "warning";
  source: "process" | "renderer" | "sqlite" | "sync" | "convergence";
  message: string;
  timestamp: string;
}
