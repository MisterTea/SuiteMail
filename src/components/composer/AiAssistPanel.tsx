import { useState, useEffect } from "react";
import type { Editor } from "@tiptap/react";
import { Wand2, Sparkles, ArrowDown, Briefcase } from "lucide-react";
import { isAiAvailable } from "@/services/ai/providerManager";
import {
  composeFromPrompt,
  generateReply,
  transformText,
  type TransformType,
} from "@/services/ai/aiService";
import { useComposerStore } from "@/stores/composerStore";

interface AiAssistPanelProps {
  editor: Editor | null;
  isReplyMode: boolean;
  accountId?: string;
}

export function AiAssistPanel({ editor, isReplyMode, accountId }: AiAssistPanelProps) {
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  // Check availability on mount and when account changes
  useEffect(() => {
    let active = true;
    isAiAvailable(accountId).then((avail) => {
      if (active) setAvailable(avail);
    });
    return () => { active = false; };
  }, [accountId]);

  if (available === null) return <p role="status" className="px-3 py-2 text-xs">Checking AI availability…</p>;
  if (!available) return <p role="status" className="px-3 py-2 text-xs">AI is unavailable for this mailbox.</p>;

  const applyGeneratedText = async (generate: () => Promise<string>, clearPrompt = false) => {
    if (!editor || loading) return;
    const originalDocument = editor.state.doc;
    const draftRecipients = useComposerStore.getState().to;
    setLoading(true);
    setError(null);
    try {
      const result = await generate();
      const current = useComposerStore.getState();
      if (!current.isOpen || editor.isDestroyed) return;
      if (editor.state.doc !== originalDocument || current.to !== draftRecipients) {
        setError("The draft changed while AI was working. Try again.");
        return;
      }
      editor.chain().focus().setContent(result).run();
      if (clearPrompt) setPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI generation failed");
    } finally {
      setLoading(false);
    }
  };

  const handleGenerate = () => {
    const instructions = prompt.trim();
    if (isReplyMode) {
      const { threadId, inReplyToMessageId, draftMessageId, quotedHtml, subject } = useComposerStore.getState();
      void applyGeneratedText(() => generateReply({
        accountId, threadId, inReplyToMessageId, draftMessageId, quotedHtml, subject,
      }, instructions || undefined), true);
    } else if (instructions) {
      void applyGeneratedText(() => composeFromPrompt(instructions), true);
    }
  };

  const handleTransform = (type: TransformType) => {
    if (!editor || editor.isEmpty) return;
    void applyGeneratedText(() => transformText(editor.getHTML(), type));
  };

  return (
    <div className="px-3 py-2 border-b border-border-secondary bg-accent/5">
      <div className="flex items-center gap-2 mb-2">
        <Sparkles size={12} className="text-accent" />
        <span className="text-xs font-medium text-accent">AI Assist</span>
      </div>

      {/* Prompt input */}
      <div className="flex items-center gap-2 mb-2">
        <input
          type="text"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleGenerate();
            }
          }}
          placeholder={isReplyMode ? "Instructions for reply (optional)..." : "Describe what to write..."}
          aria-label={isReplyMode ? "Instructions for reply" : "Describe what to write"}
          className="min-w-0 flex-1 px-2 py-1 text-xs bg-bg-tertiary border border-border-primary rounded outline-none focus:border-accent text-text-primary placeholder:text-text-tertiary"
          disabled={loading}
        />
        <button
          type="button"
          onClick={handleGenerate}
          disabled={!editor || loading || (!isReplyMode && !prompt.trim())}
          className="px-2 py-1 text-xs bg-accent text-white rounded hover:bg-accent-hover transition-colors disabled:opacity-50"
        >
          {loading ? "Working…" : isReplyMode ? "Generate Reply" : "Generate"}
        </button>
      </div>

      {/* Quick actions */}
      <div className="flex items-center gap-1.5">
        <span className="text-xs text-text-tertiary mr-1">Transform:</span>
        <QuickAction
          icon={<Wand2 size={11} />}
          label="Improve"
          onClick={() => handleTransform("improve")}
          disabled={loading}
        />
        <QuickAction
          icon={<ArrowDown size={11} />}
          label="Shorter"
          onClick={() => handleTransform("shorten")}
          disabled={loading}
        />
        <QuickAction
          icon={<Briefcase size={11} />}
          label="Formal"
          onClick={() => handleTransform("formalize")}
          disabled={loading}
        />
      </div>

      {error && (
        <p role="alert" className="text-xs text-danger mt-1">{error}</p>
      )}
    </div>
  );
}

function QuickAction({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-1 px-2 py-0.5 text-xs text-text-secondary hover:text-text-primary bg-bg-tertiary hover:bg-bg-hover rounded border border-border-primary transition-colors disabled:opacity-50"
    >
      {icon}
      {label}
    </button>
  );
}
