/**
 * Forward console output to the native app log on iOS: os_log (subsystem com.suitemail.app) and the rotating
 * Library/Logs/suitemail.log file. See docs/ios.md for how to read it. Messages are redacted here, before they
 * leave the web view: no tokens, auth headers or client secrets, and long payloads (which may hold mail) are cut.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface LogEntry { level: LogLevel; category: string; message: string }

const MAX_MESSAGE = 2000;

const REDACTIONS: [RegExp, string][] = [
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]"],
  [/\bya29\.[A-Za-z0-9._-]+/g, "[redacted-token]"],
  [/\b1\/\/[A-Za-z0-9._-]{20,}/g, "[redacted-token]"],
  [/\bGOCSPX-[A-Za-z0-9_-]+/g, "[redacted-secret]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, "[redacted-jwt]"],
  [/("?(?:access_token|refresh_token|id_token|client_secret|password|imap_password|authorization|code_verifier)"?\s*[:=]\s*"?)[^"\s,&}]+/gi, "$1[redacted]"],
  [/("?(?:body_?html|body_?text|bodyHtml|bodyText|raw)"?\s*:\s*")(?:[^"\\]|\\.)*"/gi, "$1[omitted]\""],
];

export function redactLogText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}… (+${out.length - MAX_MESSAGE} chars)` : out;
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}${value.stack ? `\n${value.stack.split("\n").slice(1, 6).join("\n")}` : ""}`;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

/** Pick a log category from the "[module]" prefix or keywords, so `log stream` can filter by category. */
export function logCategory(message: string): string {
  const tag = message.match(/^\s*\[([A-Za-z0-9_ .:-]{1,40})\]/)?.[1]?.toLowerCase() ?? "";
  const text = `${tag} ${message.slice(0, 200).toLowerCase()}`;
  if (/quota|rate.?limit|\b429\b/.test(text)) return "quota";
  if (/notif/.test(text)) return "notifications";
  if (/sync|backfill|history|filterunfiltered/.test(text)) return "sync";
  if (/gmail|google|oauth|token/.test(text)) return "gmail";
  if (/imap|smtp/.test(text)) return "imap";
  if (/\bdb\b|sqlite|migration/.test(text)) return "db";
  return "app";
}

export function formatLogEntry(level: LogLevel, args: unknown[]): LogEntry {
  const message = redactLogText(args.map(describe).join(" "));
  return { level, category: logCategory(message), message };
}

/** Patch console.* to also send entries (batched) to `send`. Returns a function that restores console. */
export function installConsoleForwarding(send: (entries: LogEntry[]) => Promise<unknown>): () => void {
  const original = { debug: console.debug, log: console.log, info: console.info, warn: console.warn, error: console.error };
  let queue: LogEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    const entries = queue;
    queue = [];
    if (entries.length) void Promise.resolve().then(() => send(entries)).catch(() => {});
  };
  const forward = (level: LogLevel, args: unknown[]) => {
    try {
      queue.push(formatLogEntry(level, args));
      if (queue.length >= 50) flush();
      else timer ??= setTimeout(flush, 250);
    } catch { /* Logging must never break the app. */ }
  };
  console.debug = (...args: unknown[]) => { original.debug.apply(console, args); forward("debug", args); };
  console.log = (...args: unknown[]) => { original.log.apply(console, args); forward("info", args); };
  console.info = (...args: unknown[]) => { original.info.apply(console, args); forward("info", args); };
  console.warn = (...args: unknown[]) => { original.warn.apply(console, args); forward("warn", args); };
  console.error = (...args: unknown[]) => { original.error.apply(console, args); forward("error", args); };
  const onError = (event: ErrorEvent) => forward("error", ["[app] Uncaught", event.error ?? event.message]);
  const onRejection = (event: PromiseRejectionEvent) => forward("error", ["[app] Unhandled rejection", event.reason]);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    if (timer) clearTimeout(timer);
    flush();
    Object.assign(console, original);
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
