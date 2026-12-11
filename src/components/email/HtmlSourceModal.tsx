import { useCallback, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import type { DbMessage } from "@/services/db/messages";
import { formatFullDate } from "@/utils/date";

interface HtmlSourceModalProps {
  messages: DbMessage[];
  onClose: () => void;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function HtmlSourceModal({ messages, onClose }: HtmlSourceModalProps) {
  const [messageId, setMessageId] = useState(() => messages[messages.length - 1]?.id);
  const [copied, setCopied] = useState(false);

  const selectedMessage = messages.find((m) => m.id === messageId) ?? messages[messages.length - 1];
  const htmlSource = selectedMessage?.body_html ?? null;

  const handleCopy = useCallback(async () => {
    if (!htmlSource) return;
    if (await copyText(htmlSource)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [htmlSource]);

  return (
    <Modal
      isOpen
      onClose={onClose}
      title="HTML source"
      width="sm:w-[44rem] sm:max-w-[90vw]"
      renderHeader={
        <div className="sticky top-0 z-10 bg-bg-primary px-4 py-3 border-b border-border-primary flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-text-primary">HTML source</h3>
          <div className="flex items-center gap-2">
            {htmlSource && (
              <button
                type="button"
                onClick={handleCopy}
                className="flex items-center gap-1 text-xs text-text-secondary hover:text-text-primary px-2.5 py-1.5 rounded-lg hover:bg-bg-hover transition-colors"
                title="Copy HTML source"
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="w-9 h-9 rounded-lg flex items-center justify-center text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors text-lg leading-none"
            >
              ×
            </button>
          </div>
        </div>
      }
    >
      <div className="max-h-[65dvh] space-y-3 overflow-y-auto overscroll-contain p-4 text-sm text-text-primary">
        {messages.length > 1 && (
          <label className="block">
            <span className="font-medium">Message</span>
            <select
              value={selectedMessage?.id ?? ""}
              onChange={(event) => {
                setMessageId(event.target.value);
                setCopied(false);
              }}
              className="mt-1 block w-full rounded-lg border border-border-primary bg-bg-secondary px-2 py-2 text-sm text-text-primary"
            >
              {messages.map((message) => (
                <option key={message.id} value={message.id}>
                  {message.from_name || message.from_address || "Unknown sender"} · {formatFullDate(message.date)}
                </option>
              ))}
            </select>
          </label>
        )}
        {htmlSource ? (
          <pre className="text-xs font-mono text-text-secondary whitespace-pre-wrap break-all select-text">
            {htmlSource}
          </pre>
        ) : (
          <p className="text-text-secondary">This message has no HTML body (plain text only).</p>
        )}
      </div>
    </Modal>
  );
}
