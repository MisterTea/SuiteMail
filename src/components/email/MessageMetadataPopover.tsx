import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { getPersonalMetadata } from "@/services/crdt/metadataCrdt";
import { getLabelsForAccount } from "@/services/db/labels";
import type { DbMessage } from "@/services/db/messages";
import { getSmartLabelResponses } from "@/services/smartLabels/smartLabelMetadata";
import { formatFullDate } from "@/utils/date";

interface MessageMetadataPopoverProps {
  accountId: string;
  threadId: string;
  messages: DbMessage[];
  onClose: () => void;
}

export function MessageMetadataPopover({ accountId, threadId, messages, onClose }: MessageMetadataPopoverProps) {
  const [messageId, setMessageId] = useState(() => messages[messages.length - 1]?.id);
  const [data, setData] = useState<{
    metadata: Awaited<ReturnType<typeof getPersonalMetadata>>;
    evaluations: Awaited<ReturnType<typeof getSmartLabelResponses>>;
    labelNames: Map<string, string>;
  }>();
  const [error, setError] = useState(false);
  const evaluations = data?.evaluations.filter((entry) => entry.messageId === messageId) ?? [];

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getPersonalMetadata(accountId, threadId),
      getSmartLabelResponses(accountId, threadId),
      getLabelsForAccount(accountId).catch(() => []),
    ]).then(([metadata, evaluations, labels]) => {
      if (!cancelled) {
        setData({ metadata, evaluations, labelNames: new Map(labels.map((label) => [label.id, label.name])) });
      }
    }).catch(() => {
      if (!cancelled) setError(true);
    });
    return () => { cancelled = true; };
  }, [accountId, threadId]);

  return (
    <Modal isOpen onClose={onClose} title="Message metadata" width="sm:w-[28rem]">
      <div className="max-h-[65dvh] space-y-4 overflow-y-auto overscroll-contain px-4 py-4 text-sm text-text-primary">
        {messages.length > 1 && (
          <label className="block">
            <span className="font-medium">Message</span>
            <select
              value={messageId}
              onChange={(event) => setMessageId(event.target.value)}
              className="mt-1 block w-full rounded-lg border border-border-primary bg-bg-secondary px-2 py-2"
            >
              {messages.map((message) => (
                <option key={message.id} value={message.id}>
                  {message.from_name || message.from_address || "Unknown sender"} · {formatFullDate(message.date)}
                </option>
              ))}
            </select>
          </label>
        )}
        {error ? <p role="alert">Couldn’t load message metadata.</p> : !data ? (
          <p role="status" className="text-text-secondary">Loading metadata…</p>
        ) : (
          <>
            <section aria-label="Deep email classification evaluations" className="space-y-3">
              <h4 className="font-semibold">Deep email classification evaluations</h4>
              {evaluations.length === 0 && <p className="text-text-secondary">No deep email classification evaluations for this message.</p>}
              {evaluations.map((evaluation) => (
                <div key={evaluation.id} className="space-y-2">
                  <time dateTime={new Date(evaluation.timestamp).toISOString()} className="text-xs text-text-secondary">
                    {formatFullDate(evaluation.timestamp)}
                  </time>
                  {evaluation.responses.map((result) => (
                    <div key={result.ruleId} className="space-y-1 rounded-lg bg-bg-secondary p-3">
                      <p className="break-words font-medium">{data.labelNames.get(result.labelId) ?? result.labelId}</p>
                      <p className="break-words text-xs text-text-secondary">{result.description}</p>
                      <p className="whitespace-pre-wrap break-words select-text">{result.response || "(Empty response)"}</p>
                      {result.matches === null && <p className="text-xs text-text-secondary">No clear yes or no decision.</p>}
                      {result.matchedCriteria && <p className="text-xs text-text-secondary">Also matched the optional filter criteria.</p>}
                    </div>
                  ))}
                </div>
              ))}
            </section>
            {data.metadata && (
              <details>
                <summary className="cursor-pointer font-medium">Conversation metadata</summary>
                <pre className="mt-2 whitespace-pre-wrap break-all text-xs text-text-secondary select-text">
                  {JSON.stringify(data.metadata, null, 2)}
                </pre>
              </details>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
