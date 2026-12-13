import { getDb } from "../db/connection";
import { platformOpenUrl as openUrl, platformFetch as appFetch } from "@/platform";
import { getCurrentUnixTimestamp } from "@/utils/timestamp";
import { normalizeEmail } from "@/utils/emailUtils";
import { getEmailProvider } from "../email/providerFactory";
import { getAccount } from "../db/accounts";
import { buildRawEmail } from "../../utils/emailBuilder";

export interface ParsedUnsubscribe {
  httpUrl: string | null;
  mailtoAddress: string | null;
  hasOneClick: boolean;
}

export interface SubscriptionEntry {
  from_address: string;
  from_name: string | null;
  latest_unsubscribe_header: string;
  latest_unsubscribe_post: string | null;
  message_count: number;
  latest_date: number;
  status: string | null;
}

/**
 * Parse List-Unsubscribe and List-Unsubscribe-Post headers into actionable data.
 */
export function parseUnsubscribeHeaders(
  listUnsubscribe: string,
  listUnsubscribePost: string | null,
): ParsedUnsubscribe {
  const httpMatch = listUnsubscribe.match(/<(https?:\/\/[^>]+)>/);
  const mailtoMatch = listUnsubscribe.match(/<mailto:([^>]+)>/);
  const hasOneClick = !!listUnsubscribePost?.toLowerCase().includes("list-unsubscribe=one-click");

  return {
    httpUrl: httpMatch?.[1] ?? null,
    mailtoAddress: mailtoMatch?.[1] ?? null,
    hasOneClick,
  };
}

/**
 * Validate an unsubscribe URL against RFC 8058 §3.1 and SSRF protections:
 * - Must use `https:` (forbids plaintext `http:`, `file:`, `javascript:`, etc.)
 * - Must not target loopback, link-local, or private RFC 1918 / ULA addresses.
 */
export function isSafeUnsubscribeUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::" || host === "::1") {
    return false;
  }
  // Reject IPv4 loopback / private / link-local / CGNAT / unspecified
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
  }
  // Reject IPv6 ULA (fc00::/7), link-local (fe80::/10), and IPv4-mapped (::ffff:...)
  if (host.includes(":")) {
    if (
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("::ffff:")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Execute unsubscribe using the best available method:
 * 1. RFC 8058 one-click HTTPS POST (no browser needed, SSRF-protected)
 * 2. mailto via the account's active email provider (Gmail, IMAP/SMTP, MSGraph, EWS)
 * 3. Fallback: open safe HTTPS URL in browser
 */
export async function executeUnsubscribe(
  accountId: string,
  threadId: string,
  fromAddress: string,
  fromName: string | null,
  listUnsubscribe: string,
  listUnsubscribePost: string | null,
): Promise<{ method: string; success: boolean }> {
  const parsed = parseUnsubscribeHeaders(listUnsubscribe, listUnsubscribePost);

  let method = "browser";
  let success = false;

  // Method 1: RFC 8058 one-click HTTPS POST (must be https:// and non-private/loopback)
  if (parsed.hasOneClick && parsed.httpUrl && isSafeUnsubscribeUrl(parsed.httpUrl)) {
    try {
      const response = await appFetch(parsed.httpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new TextEncoder().encode("List-Unsubscribe=One-Click"),
      });
      success = response.ok || response.status === 200 || response.status === 202;
      method = "http_post";
    } catch (err) {
      console.error("One-click unsubscribe failed, trying fallback:", err);
    }
  }

  // Method 2: mailto via the account's provider (supports Gmail, IMAP/Proton, MSGraph, EWS)
  if (!success && parsed.mailtoAddress) {
    try {
      const provider = await getEmailProvider(accountId);
      const to = parsed.mailtoAddress.split("?")[0] ?? parsed.mailtoAddress;
      // Extract subject from mailto params if present
      const subjectMatch = parsed.mailtoAddress.match(/subject=([^&]+)/i);
      const subject = subjectMatch ? decodeURIComponent(subjectMatch[1]!) : "unsubscribe";

      const account = await getAccount(accountId);
      const raw = buildRawEmail({
        from: account?.email ?? "",
        to: [to],
        subject,
        htmlBody: "unsubscribe",
      });
      await provider.sendMessage(raw);
      method = "mailto";
      success = true;
    } catch (err) {
      console.error("Mailto unsubscribe failed, trying fallback:", err);
    }
  }

  // Method 3: open safe HTTPS URL in browser
  if (!success && parsed.httpUrl && isSafeUnsubscribeUrl(parsed.httpUrl)) {
    try {
      await openUrl(parsed.httpUrl);
      method = "browser";
      success = true;
    } catch (err) {
      console.error("Browser unsubscribe failed:", err);
    }
  }

  // Record the action
  await recordUnsubscribeAction(
    accountId,
    threadId,
    fromAddress,
    fromName,
    method,
    parsed.httpUrl ?? parsed.mailtoAddress ?? listUnsubscribe,
    success ? (method === "browser" ? "pending" : "unsubscribed") : "failed",
  );

  return { method, success };
}

async function recordUnsubscribeAction(
  accountId: string,
  threadId: string,
  fromAddress: string,
  fromName: string | null,
  method: string,
  url: string,
  status: string,
): Promise<void> {
  const db = await getDb();
  const id = crypto.randomUUID();
  const now = getCurrentUnixTimestamp();
  await db.execute(
    `INSERT INTO unsubscribe_actions (id, account_id, thread_id, from_address, from_name, method, unsubscribe_url, status, unsubscribed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT(account_id, from_address) DO UPDATE SET
       status = $8, unsubscribed_at = $9, method = $6, thread_id = $3`,
    [id, accountId, threadId, normalizeEmail(fromAddress), fromName, method, url, status, now],
  );
}

/**
 * Get all detectable newsletter/promo subscriptions for an account.
 */
export async function getSubscriptions(accountId: string): Promise<SubscriptionEntry[]> {
  const db = await getDb();
  return db.select<SubscriptionEntry[]>(
    `SELECT
       m.from_address,
       MAX(m.from_name) as from_name,
       MAX(m.list_unsubscribe) as latest_unsubscribe_header,
       MAX(m.list_unsubscribe_post) as latest_unsubscribe_post,
       COUNT(*) as message_count,
       MAX(m.date) as latest_date,
       ua.status
     FROM messages m
     LEFT JOIN unsubscribe_actions ua ON ua.account_id = m.account_id AND ua.from_address = LOWER(m.from_address)
     WHERE m.account_id = $1 AND m.list_unsubscribe IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM thread_labels tl
         WHERE tl.account_id = m.account_id
           AND tl.thread_id = m.thread_id
           AND tl.label_id IN ('TRASH', 'SPAM')
       )
     GROUP BY LOWER(m.from_address)
     ORDER BY MAX(m.date) DESC`,
    [accountId],
  );
}

/**
 * Get unsubscribe status for a specific sender.
 */
export async function getUnsubscribeStatus(
  accountId: string,
  fromAddress: string,
): Promise<string | null> {
  const db = await getDb();
  const rows = await db.select<{ status: string }[]>(
    "SELECT status FROM unsubscribe_actions WHERE account_id = $1 AND from_address = $2",
    [accountId, normalizeEmail(fromAddress)],
  );
  return rows[0]?.status ?? null;
}
