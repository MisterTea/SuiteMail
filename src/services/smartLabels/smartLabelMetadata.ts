import { getMetadataLedgerEntries, recordMetadataLedgerEntry } from "@/services/db/metadataHistory";

/** Wire action name preserved for backwards compatibility with existing `.metadata` ledgers. */
export const DEEP_EMAIL_INSPECTION_ACTION = "evaluate_smart_labels";
export const SMART_LABEL_EVALUATION_ACTION = DEEP_EMAIL_INSPECTION_ACTION;

export interface DeepEmailInspectionResponse {
  ruleId: string;
  labelId: string;
  description: string;
  matches: boolean | null;
  matchedCriteria: boolean;
  response: string;
}

export type SmartLabelResponse = DeepEmailInspectionResponse;

interface DeepEmailInspectionEvaluation {
  id: string;
  messageId: string;
  timestamp: number;
  responses: DeepEmailInspectionResponse[];
}

export async function saveDeepEmailInspectionResponses(
  accountId: string,
  conversationId: string,
  messageId: string,
  responses: DeepEmailInspectionResponse[],
): Promise<void> {
  const id = crypto.randomUUID();
  const timestamp = Date.now();
  await recordMetadataLedgerEntry({
    id,
    accountId,
    conversationId,
    timestamp,
    entryJsonl: JSON.stringify({
      id, conversationId, timestamp, action: DEEP_EMAIL_INSPECTION_ACTION, messageId, responses,
    }),
  });
}

export const saveSmartLabelResponses = saveDeepEmailInspectionResponses;

export async function getDeepEmailInspectionResponses(
  accountId: string,
  conversationId: string,
): Promise<DeepEmailInspectionEvaluation[]> {
  const entries = await getMetadataLedgerEntries(accountId, conversationId);
  return entries.flatMap((entry) => {
    let payload;
    try {
      payload = JSON.parse(entry.entry_jsonl);
    } catch {
      return [];
    }
    if (payload?.action !== DEEP_EMAIL_INSPECTION_ACTION || typeof payload.messageId !== "string" || !Array.isArray(payload.responses)) {
      return [];
    }
    const responses: DeepEmailInspectionResponse[] = payload.responses.filter((response: Partial<DeepEmailInspectionResponse> | null): response is DeepEmailInspectionResponse =>
      typeof response?.ruleId === "string" && typeof response.labelId === "string" &&
      typeof response.description === "string" && typeof response.response === "string" &&
      (response.matches === null || typeof response.matches === "boolean") && typeof response.matchedCriteria === "boolean",
    );
    if (responses.length === 0) return [];
    return [{ id: entry.id, messageId: payload.messageId, timestamp: entry.timestamp, responses }];
  }).reverse();
}

export const getSmartLabelResponses = getDeepEmailInspectionResponses;
