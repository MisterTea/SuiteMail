import { marked } from "marked";
import { sanitizeHtml } from "@/utils/sanitize";

export function composeHtml(response: string): string {
  const text = response.trim();
  // Models sometimes wrap the entire email in a language-tagged code block.
  const fenced = /^(`{3,}|~{3,})(?:html|markdown|md)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n {0,3}\1$/i.exec(text);
  return sanitizeHtml(marked.parse(fenced?.[2] ?? text, { async: false, breaks: true }));
}
