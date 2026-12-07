import { Capacitor } from "@capacitor/core";
import { platformInvoke } from "@/platform";
import { getAllAccounts } from "@/services/db/accounts";

function isAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  } catch {
    return false;
  }
}

export type LogLevel = "log" | "info" | "warn" | "error";

export interface DiagnosticLogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
}

const MAX_LOG_ENTRIES = 500;
const MAX_ENTRY_LENGTH = 2000;
const VERBOSE_LOGCAT_STORAGE_KEY = "suitemail_verbose_logcat";

const logBuffer: DiagnosticLogEntry[] = [];
const logListeners = new Set<() => void>();
let installed = false;
let verboseLogcatCache: boolean | null = null;

export function isVerboseLogcatEnabled(): boolean {
  if (verboseLogcatCache !== null) return verboseLogcatCache;
  try {
    verboseLogcatCache = typeof localStorage !== "undefined"
      && localStorage.getItem(VERBOSE_LOGCAT_STORAGE_KEY) === "true";
  } catch {
    verboseLogcatCache = false;
  }
  return verboseLogcatCache;
}

export function setVerboseLogcatEnabled(enabled: boolean): void {
  verboseLogcatCache = enabled;
  try {
    if (typeof localStorage !== "undefined") {
      if (enabled) localStorage.setItem(VERBOSE_LOGCAT_STORAGE_KEY, "true");
      else localStorage.removeItem(VERBOSE_LOGCAT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors (e.g. restricted environments).
  }
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/"(password|access_token|refresh_token|client_secret|token|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"'],
  [/(password|access_token|refresh_token|client_secret)=([^&\s]+)/gi, "$1=[REDACTED]"],
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function formatArg(arg: unknown): string {
  if (arg instanceof Error) {
    return arg.stack ? `${arg.name}: ${arg.message}\n${arg.stack}` : `${arg.name}: ${arg.message}`;
  }
  if (typeof arg === "string") return arg;
  if (arg === null || arg === undefined || typeof arg !== "object") return String(arg);
  try {
    return JSON.stringify(arg);
  } catch {
    return Object.prototype.toString.call(arg);
  }
}

export function recordDiagnosticLog(level: LogLevel, args: unknown[]): void {
  const raw = args.map(formatArg).join(" ");
  const redacted = redactSensitiveText(raw);
  const message = redacted.length > MAX_ENTRY_LENGTH
    ? `${redacted.slice(0, MAX_ENTRY_LENGTH)}…`
    : redacted;
  logBuffer.push({
    timestamp: new Date().toISOString(),
    level,
    message,
  });
  if (logBuffer.length > MAX_LOG_ENTRIES) {
    logBuffer.splice(0, logBuffer.length - MAX_LOG_ENTRIES);
  }
  for (const listener of logListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
  if (isAndroid() && (level === "warn" || level === "error" || isVerboseLogcatEnabled())) {
    // Forward redacted warnings/errors (and info/log when verbose logcat is enabled) to Android logcat (tag: SuiteMailJs).
    void platformInvoke("log_diagnostic", { level, message }).catch(() => {});
  }
}

function hasNativeCrashBridge(): boolean {
  if (isAndroid()) return true;
  try {
    if (Capacitor.isNativePlatform()) return true;
  } catch {
    // ignore
  }
  return typeof window !== "undefined" && Boolean((window as { supermail?: unknown }).supermail);
}

export function recordCrashBreadcrumb(category: string, detail?: string): void {
  if (!hasNativeCrashBridge()) return;
  const cleanDetail = detail ? redactSensitiveText(detail) : "";
  void platformInvoke("record_breadcrumb", { category, detail: cleanDetail }).catch(() => {});
}

export function reportFatalJsError(summary: string, stack?: string): void {
  if (!hasNativeCrashBridge()) return;
  void platformInvoke("report_js_error", {
    summary: redactSensitiveText(summary),
    stack: stack ? redactSensitiveText(stack) : "",
  }).catch(() => {});
}

export function getDiagnosticLogEntries(): DiagnosticLogEntry[] {
  return [...logBuffer];
}

export function clearDiagnosticLogs(): void {
  logBuffer.length = 0;
  for (const listener of logListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeDiagnosticLogs(listener: () => void): () => void {
  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
}

/**
 * Installs a lightweight ring-buffer listener around console methods and
 * global unhandled error events so users can package recent logs for support.
 */
export function installDiagnosticLogCapture(): void {
  if (installed || typeof console === "undefined") return;
  installed = true;

  const levels: LogLevel[] = ["log", "info", "warn", "error"];
  for (const level of levels) {
    const original = console[level]?.bind(console);
    if (!original) continue;
    console[level] = (...args: unknown[]) => {
      try {
        recordDiagnosticLog(level, args);
      } catch {
        // Never interfere with console logging
      }
      original(...args);
    };
  }

  if (typeof window !== "undefined") {
    window.addEventListener("error", (event) => {
      const summary = `[window.error] ${event.message || "Uncaught error"}${event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : ""}`;
      recordDiagnosticLog("error", [
        summary,
        event.error ?? "",
      ]);
      const stack = event.error instanceof Error ? event.error.stack : undefined;
      reportFatalJsError(summary, stack);
    });
    window.addEventListener("unhandledrejection", (event) => {
      recordDiagnosticLog("error", ["[unhandledrejection]", event.reason]);
      const reason = event.reason;
      const summary = `[unhandledrejection] ${reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason)}`;
      const stack = reason instanceof Error ? reason.stack : undefined;
      reportFatalJsError(summary, stack);
    });
  }
}

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 1) return email ? `***${email.slice(Math.max(0, at))}` : "(unknown)";
  return `${email[0]}***${email.slice(at)}`;
}

async function fetchNativeLogs(): Promise<string> {
  if (!isAndroid()) return "";
  try {
    const logs = await platformInvoke<string>("get_recent_logs");
    return typeof logs === "string" ? redactSensitiveText(logs.trim()) : "";
  } catch (err) {
    return `(could not read native logs: ${err instanceof Error ? err.message : String(err)})`;
  }
}

/**
 * Builds a complete, redacted plain-text diagnostic package containing
 * app/device metadata, account sync summaries, recent JS logs, and native logs.
 */
export async function buildDiagnosticLogPackage(): Promise<{ filename: string; content: string }> {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const filename = `suitemail-logs-${stamp}.txt`;

  const lines: string[] = [
    "=== SuiteMail Diagnostic Log Package ===",
    `Generated: ${now.toISOString()}`,
    `Route: ${typeof location !== "undefined" ? location.pathname : "unknown"}`,
    `Platform: ${isAndroid() ? "Android" : (typeof navigator !== "undefined" ? navigator.platform : "unknown")}`,
    `User-Agent: ${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`,
    "",
  ];

  // Account summary (redacted)
  try {
    const accounts = await getAllAccounts();
    lines.push(`=== Accounts (${accounts.length}) ===`);
    for (const acc of accounts) {
      const lastSync = acc.last_sync_at
        ? new Date(acc.last_sync_at * 1000).toISOString()
        : "never";
      lines.push(
        `- ${maskEmail(acc.email)} | provider=${acc.provider} | auth=${acc.auth_method ?? "n/a"} | host=${acc.imap_host ?? "n/a"} | lastSync=${lastSync}`,
      );
    }
    lines.push("");
  } catch (err) {
    lines.push(`=== Accounts ===`, `(unavailable: ${err instanceof Error ? err.message : String(err)})`, "");
  }

  // Recent JS logs
  lines.push(`=== Recent App Logs (${logBuffer.length} entries) ===`);
  if (logBuffer.length === 0) {
    lines.push("(no app logs recorded yet)");
  } else {
    for (const entry of logBuffer) {
      lines.push(`${entry.timestamp} [${entry.level.toUpperCase()}] ${entry.message}`);
    }
  }
  lines.push("");

  // Native Android logs
  const nativeLogs = await fetchNativeLogs();
  if (nativeLogs) {
    lines.push("=== Recent Native Logs ===");
    lines.push(nativeLogs);
    lines.push("");
  }

  return { filename, content: lines.join("\n") };
}

/**
 * Returns a compact tail of recent diagnostic logs suitable for appending
 * to an inline bug report.
 */
export async function getRecentLogsForBugReport(maxChars = 6000): Promise<string> {
  const { content } = await buildDiagnosticLogPackage();
  if (content.length <= maxChars) return content;
  return `...(truncated)...\n${content.slice(content.length - maxChars)}`;
}

/**
 * Packages recent logs and shares/downloads them using the native share sheet
 * on Android or a browser download on desktop/web.
 */
export async function exportDiagnosticLogs(): Promise<{ filename: string; method: "share" | "download" }> {
  const { filename, content } = await buildDiagnosticLogPackage();

  if (isAndroid()) {
    await platformInvoke<boolean>("export_diagnostic_logs", { filename, content });
    return { filename, method: "share" };
  }

  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    URL.revokeObjectURL(url);
  }
  return { filename, method: "download" };
}
