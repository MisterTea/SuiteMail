import { getEnabledSmartLabelRules } from "@/services/db/smartLabelRules";
import { messageMatchesFilter } from "@/services/filters/filterEngine";
import { classifyMessageBySmartLabel } from "@/services/ai/aiService";
import type { FilterCriteria } from "@/services/db/filters";
import type { ParsedMessage } from "@/services/gmail/messageParser";
import { saveSmartLabelResponses, type SmartLabelResponse } from "./smartLabelMetadata";
import { syncPendingSmartLabelMetadata } from "@/services/imap/metadataSidecarSync";

export interface SmartLabelMatch {
  threadId: string;
  labelIds: string[];
}

function parseCriteria(json: string | null): FilterCriteria | undefined {
  if (!json) return undefined;
  try {
    const criteria = JSON.parse(json) as FilterCriteria | null;
    if (criteria && Object.keys(criteria).length > 0) return criteria;
  } catch {
    // Invalid saved criteria do not prevent AI evaluation.
  }
}

export async function matchSmartLabels(
  accountId: string,
  messages: ParsedMessage[],
): Promise<SmartLabelMatch[]> {
  if (messages.length === 0) return [];
  const rules = (await getEnabledSmartLabelRules(accountId)).map((rule) => ({
    ...rule,
    criteria: parseCriteria(rule.criteria_json),
  }));
  if (rules.length === 0) return [];

  const threadLabels = new Map<string, Set<string>>();
  const seenMessageIds = new Set<string>();
  let hasResponses = false;
  for (const message of messages) {
    if (seenMessageIds.has(message.id)) continue;
    seenMessageIds.add(message.id);
    const labels = threadLabels.get(message.threadId) ?? new Set<string>();
    const responses: SmartLabelResponse[] = [];
    const { fromAddress, subject, snippet } = message;

    for (const rule of rules) {
      const matchedCriteria = rule.criteria ? messageMatchesFilter(message, rule.criteria) : false;
      if (matchedCriteria) labels.add(rule.label_id);

      try {
        const result = await classifyMessageBySmartLabel({ fromAddress, subject, snippet }, rule.ai_description);
        responses.push({
          ruleId: rule.id,
          labelId: rule.label_id,
          description: rule.ai_description,
          matchedCriteria,
          ...result,
        });
        if (result.matches === true) labels.add(rule.label_id);
      } catch (error) {
        console.error("Smart label AI classification failed:", error);
      }
    }

    if (responses.length > 0) {
      await saveSmartLabelResponses(accountId, message.threadId, message.id, responses);
      hasResponses = true;
    }
    if (labels.size > 0) threadLabels.set(message.threadId, labels);
  }

  if (hasResponses) void syncPendingSmartLabelMetadata(accountId);
  return Array.from(threadLabels, ([threadId, labels]) => ({ threadId, labelIds: [...labels] }));
}
