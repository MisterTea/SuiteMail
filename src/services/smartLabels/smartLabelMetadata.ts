import { getMetadataLedgerEntries, recordMetadataLedgerEntry } from "@/services/db/metadataHistory";

export const SMART_LABEL_EVALUATION_ACTION = "evaluate_smart_labels";

export interface SmartLabelResponse {
  ruleId: string;
  labelId: string;
  description: string;
  matches: boolean | null;
  matchedCriteria: boolean;
  response: string;
}

interface SmartLabelEvaluation {
  id: string;
  messageId: string;
  timestamp: number;
  responses: SmartLabelResponse[];
}

export async function saveSmartLabelResponses(
  accountId: string,
  conversationId: string,
  messageId: string,
  responses: SmartLabelResponse[],
): Promise<void> {
  const id = crypto.randomUUID();
  const timestamp = Date.now();
  await recordMetadataLedgerEntry({
    id,
    accountId,
    conversationId,
    timestamp,
    entryJsonl: JSON.stringify({
      id, conversationId, timestamp, action: SMART_LABEL_EVALUATION_ACTION, messageId, responses,
    }),
  });
}

export async function getSmartLabelResponses(accountId: string, conversationId: string): Promise<SmartLabelEvaluation[]> {
  const entries = await getMetadataLedgerEntries(accountId, conversationId);
  return entries.flatMap((entry) => {
    let payload;
    try {
      payload = JSON.parse(entry.entry_jsonl);
    } catch {
      return [];
    }
    if (payload?.action !== SMART_LABEL_EVALUATION_ACTION || typeof payload.messageId !== "string" || !Array.isArray(payload.responses)) {
      return [];
    }
    const responses: SmartLabelResponse[] = payload.responses.filter((response: Partial<SmartLabelResponse> | null): response is SmartLabelResponse =>
      typeof response?.ruleId === "string" && typeof response.labelId === "string" &&
      typeof response.description === "string" && typeof response.response === "string" &&
      (response.matches === null || typeof response.matches === "boolean") && typeof response.matchedCriteria === "boolean",
    );
    if (responses.length === 0) return [];
    return [{ id: entry.id, messageId: payload.messageId, timestamp: entry.timestamp, responses }];
  }).reverse();
}
