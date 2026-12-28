import { Capacitor } from "@capacitor/core";
import { getActiveProvider } from "./providerManager";
import { getAiCache, setAiCache } from "@/services/db/aiCache";
import { AiError } from "./errors";
import { composeHtml } from "./composeHtml";
import { getMailboxAiBoolean } from "./mailboxAiSettings";
import type { AiCompletionRequest } from "./types";
import { getMessagesForThread, type DbMessage } from "@/services/db/messages";
import type { Thread } from "@/stores/threadStore";
import { platformInvoke } from "@/platform";
import {
  SUMMARIZE_PROMPT,
  INBOX_SUMMARY_PROMPT,
  COMPOSE_PROMPT,
  REPLY_PROMPT,
  IMPROVE_PROMPT,
  SHORTEN_PROMPT,
  FORMALIZE_PROMPT,
  CATEGORIZE_PROMPT,
  SMART_REPLY_PROMPT,
  ASK_INBOX_PROMPT,
  SMART_LABEL_PROMPT,
  EXTRACT_TASK_PROMPT,
  TRANSLATE_PROMPT,
} from "./prompts";

async function callAi(
  systemPrompt: string,
  userContent: string,
  responseFormat?: AiCompletionRequest["responseFormat"],
): Promise<string> {
  try {
    const provider = await getActiveProvider();
    return await provider.complete({ systemPrompt, userContent, ...(responseFormat && { responseFormat }) });
  } catch (err) {
    if (err instanceof AiError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("401") || message.includes("authentication")) {
      throw new AiError("AUTH_ERROR", "Invalid API key");
    }
    if (message.includes("429") || message.includes("rate")) {
      throw new AiError("RATE_LIMITED", "Rate limited — please try again shortly");
    }
    throw new AiError("NETWORK_ERROR", message);
  }
}

async function requireIosMailboxAi(accountId?: string): Promise<void> {
  if (Capacitor.getPlatform() === "ios" && !(await getMailboxAiBoolean("ai_enabled", accountId))) {
    throw new AiError("NOT_CONFIGURED", "Enable AI for this mailbox in Mailbox Settings.");
  }
}

function messageWithHeaders(msg: DbMessage, body: string): string {
  const from = msg.from_name
    ? `${msg.from_name} <${msg.from_address}>`
    : (msg.from_address ?? "Unknown");
  const date = new Date(msg.date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `From: ${from}\nDate: ${date}\n\n${body}`;
}

function formatMessage(msg: DbMessage, body = (msg.body_text ?? msg.snippet ?? "").trim()): string {
  return `<email_content>${messageWithHeaders(msg, body)}</email_content>`;
}

function stripQuotedLines(text: string): string {
  const lines = text.split(/\r\n?|\n/);
  const authored: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (/^\s*>/.test(line)) continue;
    if (line.trim() === "--") break;
    if (/^\s*-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}\s*$/i.test(line) ||
        /^\s*Begin forwarded message:\s*$/i.test(line)) break;

    // Outlook includes a copied header before the old message.
    if (/^\s*From:/i.test(line) &&
        /^\s*(?:Sent|Date):/i.test(lines[index + 1] ?? "") &&
        lines.slice(index + 2, index + 6).some((header) => /^\s*Subject:/i.test(header))) break;

    const isSingleLineAttribution = /^\s*On .+ wrote:\s*$/i.test(line);
    const isWrappedAttribution = !isSingleLineAttribution
      && /^\s*On\s+\S/i.test(line)
      && /\bwrote:\s*$/i.test(lines[index + 1] ?? "");
    if (isSingleLineAttribution || isWrappedAttribution) {
      const afterIndex = isWrappedAttribution ? index + 2 : index + 1;
      const nextLine = lines.slice(afterIndex).find((next) => next.trim());
      if (nextLine && !/^\s*>/.test(nextLine)) break;
      if (isWrappedAttribution) index++;
      continue;
    }
    authored.push(line);
  }
  return authored.join("\n").trim();
}

function parseMessageHtml(html: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = html.replace(/<\/(?:p|div|li|tr|h[1-6])>|<br\b[^>]*>/gi, "$&\n");
  template.content.querySelectorAll("script, style, head").forEach((node) => node.remove());
  return template.content;
}

function summaryMessageText(message: DbMessage): string {
  const plainText = message.body_text?.trim();
  if (message.body_html) {
    const content = parseMessageHtml(message.body_html);
    const quotes = content.querySelectorAll(
      "blockquote, .quoted-message, .gmail_quote, .gmail_attr, .yahoo_quoted, .protonmail_quote, .moz-cite-prefix",
    );
    const outlookHeader = content.querySelector("#divRplyFwdMsg");
    if (quotes.length || outlookHeader || !plainText) {
      outlookHeader?.before("\n-----Original Message-----\n");
      // Mark removed blocks as quoted lines so a preceding attribution can be
      // removed without dropping an inline response after the block.
      quotes.forEach((node) => node.replaceWith("\n>\n"));
      const htmlText = content.textContent?.trim();
      if (quotes.length || htmlText) return stripQuotedLines(htmlText ?? "");
    }
  }
  return stripQuotedLines(plainText || message.snippet || "");
}

const THREAD_SUMMARY_CACHE_TYPE = "summary_v5";

function stripLeadingGreeting(text: string): string {
  const trimmed = text.trim();
  const onlyGreeting = /^(?:hi|hello|hey|dear|greetings|howdy|good\s+(?:morning|afternoon|evening|day))(?:,?\s+[\p{L}'.&-]+){0,4}\s*[!,.]?$/iu;
  if (!trimmed || onlyGreeting.test(trimmed)) return trimmed;
  const lineGreeting = /^(?:hi|hello|hey|dear|greetings|howdy|good\s+(?:morning|afternoon|evening|day))\b[^\r\n]{0,60}[!,.:]?\s*(?:\r?\n)+/i;
  const inlineGreeting = /^(?:hi|hello|hey|dear|greetings|howdy|good\s+(?:morning|afternoon|evening|day))\b[^.!?\r\n]{0,40}[,!]\s+/i;
  const vocativeGreeting = /^(?!(?:Yes|No|Sure|Ok|Okay|Thanks|Thank|Sorry|Please|Note|FYI|Update|Reminder|Warning|Important|However|Unfortunately|Actually|Also|Just|Well|Great|Awesome|Perfect|Sounds|Agreed|Confirmed|Done|Attached)\b)[A-Z][\p{L}'.-]*(?:\s+(?:(?:and|&)\s+)?[A-Z][\p{L}'.-]*){0,3}\s*[,!]\s*(?:\r?\n)+/u;
  const stripped = (lineGreeting.test(trimmed)
    ? trimmed.replace(lineGreeting, "")
    : inlineGreeting.test(trimmed)
      ? trimmed.replace(inlineGreeting, "")
      : trimmed.replace(vocativeGreeting, "")
  ).trim();
  return stripped || trimmed;
}

interface SummaryTurn {
  from: string | null;
  senderKey: string;
  body: string;
}

function summarizeAndroidMail(
  subject: string,
  messages: SummaryTurn[],
  useModel: boolean,
  preview: boolean,
) {
  const authored = messages.filter(({ body }) => body);
  const body = authored.map((message) => message.body).join("\n\n");

  const mergedTurns: SummaryTurn[] = [];
  for (const message of authored) {
    const previous = mergedTurns[mergedTurns.length - 1];
    if (previous && message.senderKey && previous.senderKey === message.senderKey) {
      previous.body = `${previous.body}\n\n${stripLeadingGreeting(message.body)}`;
    } else {
      mergedTurns.push({ ...message });
    }
  }

  const distinctSenders = new Set(mergedTurns.map((turn) => turn.senderKey).filter(Boolean));
  const summarySubject = distinctSenders.size === 1
    ? subject.replace(/^(?:re:\s*)+/i, "").trim() || subject
    : subject;

  const modelBody = useModel
    ? mergedTurns.map(({ from, body }) => `From: ${from || "Unknown"}\n${stripLeadingGreeting(body)}`).join("\n\n")
    : undefined;
  return platformInvoke<{ text: string; generated: boolean }>("summarize_mail", {
    subject: summarySubject, body, useModel, preview, ...(modelBody && { modelBody }),
  });
}

function recentSummaryMessages(messages: DbMessage[]): SummaryTurn[] {
  const recent = messages.slice(-4);
  return recent.map((message, index) => ({
    from: message.from_name || message.from_address,
    senderKey: (message.from_address || message.from_name || "").trim().toLowerCase(),
    body: summaryMessageText(message).slice(0, index === recent.length - 1 ? 3200 : 900),
  }));
}

export async function summarizeThread(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
  refresh = false,
): Promise<string> {
  const android = Capacitor.getPlatform() === "android";
  const useModel = android && await getMailboxAiBoolean("ai_mediapipe_summaries", accountId);
  const cacheType = android
    ? `${THREAD_SUMMARY_CACHE_TYPE}_${useModel ? "mediapipe" : "heuristic"}`
    : THREAD_SUMMARY_CACHE_TYPE;
  if (!refresh) {
    const cached = await getAiCache(accountId, threadId, cacheType);
    if (cached) return cached;
  }

  await requireIosMailboxAi(accountId);
  const subject = messages[0]?.subject ?? "No subject";
  if (android) {
    const summary = await summarizeAndroidMail(subject, recentSummaryMessages(messages), useModel, false);
    if (summary.text && (!useModel || summary.generated)) {
      await setAiCache(accountId, threadId, cacheType, summary.text);
    }
    return summary.text;
  }
  const formatted = messages.map((message) => formatMessage(message, summaryMessageText(message))).join("\n---\n");
  const combined = `Subject: ${subject}\n\n${formatted}`.slice(0, 6000);
  const summary = await callAi(SUMMARIZE_PROMPT, combined);

  // Cache the result
  await setAiCache(accountId, threadId, THREAD_SUMMARY_CACHE_TYPE, summary);
  return summary;
}

const INBOX_SUMMARY_CACHE_TYPE = "inbox_summary_v5";
let inboxSummaryQueue: Promise<void> = Promise.resolve();

export async function summarizeInboxThread(
  { accountId, id, subject, lastMessageAt, messageCount }: Pick<Thread, "accountId" | "id" | "subject" | "lastMessageAt" | "messageCount">,
  signal: AbortSignal,
): Promise<string | null> {
  const android = Capacitor.getPlatform() === "android";
  const useModel = android && await getMailboxAiBoolean("ai_mediapipe_summaries", accountId);
  const cacheType = android
    ? `${INBOX_SUMMARY_CACHE_TYPE}_${useModel ? "mediapipe" : "heuristic"}`
    : INBOX_SUMMARY_CACHE_TYPE;
  const revision = `${lastMessageAt}:${messageCount}\n`;
  const readCachedSummary = async () => {
    const cached = await getAiCache(accountId, id, cacheType);
    return cached?.startsWith(revision) ? cached.slice(revision.length) : null;
  };

  const cached = await readCachedSummary();
  if (cached || signal.aborted) return cached;

  // Keep scrolling from firing a burst of concurrent model requests.
  const request = inboxSummaryQueue.then(async () => {
    if (signal.aborted) return null;
    const cached = await readCachedSummary();
    if (cached || signal.aborted) return cached;

    const messages = await getMessagesForThread(accountId, id);
    if (messages.length !== messageCount || !messages.length || signal.aborted) return null;

    const recent = recentSummaryMessages(messages);
    if (android) {
      const summary = await summarizeAndroidMail(subject ?? "", recent, useModel, true);
      if (summary.text && (!useModel || summary.generated)) {
        await setAiCache(accountId, id, cacheType, revision + summary.text);
      }
      return summary.text || null;
    }
    const content = JSON.stringify({
      subject,
      messages: recent.map(({ from, body }) => ({ from, body })),
    });
    const summary = (await callAi(INBOX_SUMMARY_PROMPT, content)).replace(/\s+/g, " ").trim();
    if (summary) await setAiCache(accountId, id, cacheType, revision + summary);
    return summary || null;
  });
  inboxSummaryQueue = request.then(() => undefined, () => undefined);
  return request;
}

export async function composeFromPrompt(instructions: string): Promise<string> {
  return composeHtml(await callAi(COMPOSE_PROMPT, instructions));
}

interface ReplyContext {
  accountId: string | undefined;
  threadId: string | null;
  inReplyToMessageId: string | null;
  draftMessageId: string | null;
  quotedHtml: string | null;
  subject: string;
}

export async function generateReply(context: ReplyContext, instructions?: string): Promise<string> {
  const { accountId, threadId, inReplyToMessageId, draftMessageId, quotedHtml, subject } = context;
  const messages = accountId && threadId ? await getMessagesForThread(accountId, threadId) : [];
  const replyIndex = messages.findIndex((message) => message.id === inReplyToMessageId);
  const conversation = (replyIndex >= 0 ? messages.slice(0, replyIndex + 1) : messages)
    .filter((message) => message.id !== draftMessageId)
    .flatMap((message) => {
      const body = summaryMessageText(message);
      return body ? [messageWithHeaders(message, body)] : [];
    });
  const source = conversation.length ? conversation.join("\n---\n")
    : quotedHtml ? parseMessageHtml(quotedHtml).textContent?.trim() : "";
  const combined = source?.slice(-4000);
  if (!combined) throw new Error("No original messages are available for this reply.");
  const emailContent = `<email_content>Subject: ${subject}\n\n${combined}</email_content>`;
  const userContent = instructions
    ? `${emailContent}\n\nInstructions: ${instructions}`
    : emailContent;
  return composeHtml(await callAi(REPLY_PROMPT, userContent));
}

export type TransformType = "improve" | "shorten" | "formalize";

export async function transformText(
  text: string,
  type: TransformType,
): Promise<string> {
  const prompts: Record<TransformType, string> = {
    improve: IMPROVE_PROMPT,
    shorten: SHORTEN_PROMPT,
    formalize: FORMALIZE_PROMPT,
  };
  return composeHtml(await callAi(prompts[type], text));
}

export async function generateSmartReplies(
  threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<string[]> {
  // Check cache first
  const cached = await getAiCache(accountId, threadId, "smart_replies");
  if (cached) {
    try {
      return JSON.parse(cached) as string[];
    } catch {
      // Corrupted cache, regenerate
    }
  }

  const formatted = messages.map((message) => formatMessage(message)).join("\n---\n");
  const combined = formatted.slice(0, 4000);
  const result = await callAi(SMART_REPLY_PROMPT, `<email_content>${combined}</email_content>`, "string-array");

  // Parse JSON array from response
  let replies: string[];
  try {
    // Extract JSON array from the response (handle potential markdown wrapping)
    // Use non-greedy match to avoid capturing extra content
    const jsonMatch = result.match(/\[[\s\S]*?\]/);
    replies = jsonMatch ? JSON.parse(jsonMatch[0]) as string[] : [result];
  } catch {
    // If parsing fails, split by newlines as fallback
    replies = result
      .split("\n")
      .map((l) => l.replace(/^\d+\.\s*/, "").trim())
      .filter(Boolean)
      .slice(0, 3);
  }

  // Validate and sanitize each reply
  replies = replies
    .filter((r): r is string => typeof r === "string")
    .map((r) => r.replace(/<[^>]*>/g, "").slice(0, 200));

  // Ensure exactly 3 replies
  while (replies.length < 3) replies.push("Thanks for the update.");
  replies = replies.slice(0, 3);

  // Cache the result
  await setAiCache(accountId, threadId, "smart_replies", JSON.stringify(replies));
  return replies;
}

export async function askInbox(
  question: string,
  accountId: string,
  context: string,
): Promise<string> {
  await requireIosMailboxAi(accountId);
  const userContent = `<email_content>${context}</email_content>\n\nQuestion: ${question}`;
  return callAi(ASK_INBOX_PROMPT, userContent);
}

const VALID_CATEGORIES = new Set(["Primary", "Updates", "Promotions", "Social", "Newsletters"]);

export async function categorizeThreads(
  threads: { id: string; subject: string; snippet: string; fromAddress: string }[],
): Promise<Map<string, string>> {
  const input = threads
    .map((t) => `<email_content>ID:${t.id} | From:${t.fromAddress} | Subject:${t.subject} | ${t.snippet}</email_content>`)
    .join("\n");

  const validThreadIds = new Set(threads.map((t) => t.id));

  const result = await callAi(CATEGORIZE_PROMPT, input);
  const categories = new Map<string, string>();

  for (const line of result.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const threadId = trimmed.slice(0, colonIdx).trim();
    const category = trimmed.slice(colonIdx + 1).trim();
    // Validate: only accept known thread IDs and valid categories
    if (threadId && category && validThreadIds.has(threadId) && VALID_CATEGORIES.has(category)) {
      categories.set(threadId, category);
    }
  }

  return categories;
}

export async function classifyMessageBySmartLabel(
  email: { subject: string | null; snippet: string; fromAddress: string | null },
  description: string,
): Promise<{ matches: boolean | null; response: string }> {
  const response = await callAi(SMART_LABEL_PROMPT, JSON.stringify({ description, email }));
  const decision = /^\s*(yes|no)(?=$|[\s.,:;!?–—-])/i.exec(response)?.[1]?.toLowerCase();
  return { matches: decision ? decision === "yes" : null, response };
}

export async function extractTaskFromThread(
  _threadId: string,
  accountId: string,
  messages: DbMessage[],
): Promise<string> {
  await requireIosMailboxAi(accountId);
  const subject = messages[0]?.subject ?? "No subject";
  const formatted = messages.map((message) => formatMessage(message)).join("\n---\n");
  const combined = `<email_content>Subject: ${subject}\n\n${formatted}</email_content>`.slice(0, 6000);
  return callAi(EXTRACT_TASK_PROMPT, combined);
}

export async function translateEmail(
  text: string,
  targetLanguage = "English",
  accountId?: string,
): Promise<string> {
  await requireIosMailboxAi(accountId);
  const userContent = `Target language: ${targetLanguage}\n\nEmail to translate:\n<email_content>${text}</email_content>`;
  return callAi(TRANSLATE_PROMPT, userContent);
}

export async function testConnection(): Promise<boolean> {
  try {
    const provider = await getActiveProvider();
    return await provider.testConnection();
  } catch {
    return false;
  }
}
