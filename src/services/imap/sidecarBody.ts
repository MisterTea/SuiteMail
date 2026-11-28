/**
 * Helpers for reading and identifying SuiteMail IMAP sidecar messages.
 *
 * Some IMAP providers (such as Proton Mail / Proton Bridge) wrap appended
 * text/JSON payloads in HTML (`<html><body>...</body></html>`) when storing
 * messages, and expose messages from user subfolders inside `All Mail`.
 */

const HTML_ENTITY_MAP: Record<string, string> = {
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in HTML_ENTITY_MAP) return HTML_ENTITY_MAP[lower]!;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function stripHtmlToText(html: string): string {
  const withNewlines = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|pre)>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(withNewlines).trim();
}

/**
 * Extract the plain JSON/JSONL body from an IMAP sidecar message,
 * transparently unwrapping HTML if the server converted the body to HTML.
 */
export function extractSidecarBodyText(
  bodyText: string | null | undefined,
  bodyHtml: string | null | undefined,
): string {
  const text = (bodyText ?? "").trim();
  if (text) {
    return text.startsWith("<") ? stripHtmlToText(text) : text;
  }
  const html = (bodyHtml ?? "").trim();
  if (!html) return "";
  return html.startsWith("<") ? stripHtmlToText(html) : html;
}

const SIDECAR_SUBJECT_PREFIXES = [
  "SuperMail-Settings:",
  "SuperMail-Personal-Metadata:",
  "SuperMail-Metadata-Ledger:",
];

/**
 * Returns true if an IMAP message subject belongs to a SuiteMail sidecar
 * record (which can appear in virtual folders like Proton's `All Mail`).
 */
export function isSidecarEmailSubject(subject: string | null | undefined): boolean {
  if (!subject) return false;
  const trimmed = subject.trim();
  return SIDECAR_SUBJECT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}
