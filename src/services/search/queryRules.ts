import type { FilterCriteria } from "@/services/db/filters";

/**
 * Bidirectional conversion between SuperMail search query strings
 * (including Smart Folder dynamic date tokens) and structured visual rules.
 */

export type QueryRuleType =
  | "from"
  | "to"
  | "subject"
  | "label"
  | "status"
  | "hasAttachment"
  | "after"
  | "before"
  | "text";

export type StatusRuleValue = "unread" | "read" | "starred";
export type RelativeDateToken = "__TODAY__" | "__LAST_7_DAYS__" | "__LAST_30_DAYS__";

export interface QueryRule {
  id: string;
  type: QueryRuleType;
  value: string;
}

export const RULE_TYPE_OPTIONS: { value: QueryRuleType; label: string }[] = [
  { value: "from", label: "From" },
  { value: "to", label: "To" },
  { value: "subject", label: "Subject" },
  { value: "label", label: "Label" },
  { value: "status", label: "Status" },
  { value: "hasAttachment", label: "Attachment" },
  { value: "after", label: "After date" },
  { value: "before", label: "Before date" },
  { value: "text", label: "Contains text" },
];

export const STATUS_OPTIONS: { value: StatusRuleValue; label: string }[] = [
  { value: "unread", label: "Unread" },
  { value: "read", label: "Read" },
  { value: "starred", label: "Starred" },
];

export const RELATIVE_DATE_OPTIONS: { value: RelativeDateToken; label: string }[] = [
  { value: "__TODAY__", label: "Today" },
  { value: "__LAST_7_DAYS__", label: "Last 7 days" },
  { value: "__LAST_30_DAYS__", label: "Last 30 days" },
];

const RELATIVE_DATE_SET = new Set<string>(RELATIVE_DATE_OPTIONS.map((o) => o.value));

export function isRelativeDateToken(value: string): value is RelativeDateToken {
  return RELATIVE_DATE_SET.has(value);
}

const OPERATOR_REGEX =
  /(?:^|\s)(from|to|subject|has|is|before|after|label):\s*(?:"([^"]+)"|(\S+))/gi;

let nextRuleCounter = 1;
export function createRuleId(): string {
  return `rule-${nextRuleCounter++}`;
}

export function getDefaultValueForRuleType(type: QueryRuleType, availableLabels: string[] = []): string {
  switch (type) {
    case "status":
      return "unread";
    case "hasAttachment":
      return "attachment";
    case "after":
      return "__LAST_7_DAYS__";
    case "before":
      return "__TODAY__";
    case "label":
      return availableLabels[0] ?? "";
    default:
      return "";
  }
}

/**
 * Normalize a date string (YYYY/MM/DD or YYYY-MM-DD) to YYYY-MM-DD for HTML date inputs.
 * Leaves relative tokens (__TODAY__, etc.) unchanged.
 */
export function normalizeDateForInput(value: string): string {
  if (isRelativeDateToken(value)) return value;
  const match = value.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) return "";
  const [, year, month, day] = match;
  return `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`;
}

/**
 * Format an input date (YYYY-MM-DD) into SuperMail's canonical query format (YYYY/MM/DD).
 * Leaves relative tokens unchanged.
 */
function formatDateForQuery(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (isRelativeDateToken(trimmed)) return trimmed;
  return trimmed.replace(/-/g, "/");
}

function quoteIfNeeded(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/\s/.test(trimmed)) {
    return `"${trimmed.replace(/"/g, "")}"`;
  }
  return trimmed;
}

/**
 * Parse a raw search query string into an ordered list of visual rules.
 * Preserves dynamic date tokens (__TODAY__, __LAST_7_DAYS__, __LAST_30_DAYS__).
 */
export function parseQueryToRules(query: string): QueryRule[] {
  const rules: QueryRule[] = [];
  if (!query.trim()) return rules;

  OPERATOR_REGEX.lastIndex = 0;
  const matches: { start: number; end: number }[] = [];
  let match: RegExpExecArray | null;

  while ((match = OPERATOR_REGEX.exec(query)) !== null) {
    const operator = match[1]!.toLowerCase();
    const rawValue = (match[2] ?? match[3] ?? "").trim();

    let recognized = true;

    switch (operator) {
      case "from":
        rules.push({ id: createRuleId(), type: "from", value: rawValue });
        break;
      case "to":
        rules.push({ id: createRuleId(), type: "to", value: rawValue });
        break;
      case "subject":
        rules.push({ id: createRuleId(), type: "subject", value: rawValue });
        break;
      case "label":
        rules.push({ id: createRuleId(), type: "label", value: rawValue });
        break;
      case "has":
        if (rawValue.toLowerCase() === "attachment") {
          rules.push({ id: createRuleId(), type: "hasAttachment", value: "attachment" });
        } else {
          recognized = false;
        }
        break;
      case "is": {
        const lower = rawValue.toLowerCase();
        if (lower === "unread" || lower === "read" || lower === "starred") {
          rules.push({ id: createRuleId(), type: "status", value: lower });
        } else {
          recognized = false;
        }
        break;
      }
      case "after": {
        const normalized = normalizeDateForInput(rawValue);
        if (normalized) {
          rules.push({ id: createRuleId(), type: "after", value: normalized });
        } else {
          recognized = false;
        }
        break;
      }
      case "before": {
        const normalized = normalizeDateForInput(rawValue);
        if (normalized) {
          rules.push({ id: createRuleId(), type: "before", value: normalized });
        } else {
          recognized = false;
        }
        break;
      }
      default:
        recognized = false;
    }

    if (recognized) {
      matches.push({ start: match.index, end: match.index + match[0].length });
    }
  }

  let remaining = query;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    remaining = remaining.slice(0, m.start) + remaining.slice(m.end);
  }

  const freeText = remaining.replace(/\s+/g, " ").trim();
  if (freeText) {
    rules.push({ id: createRuleId(), type: "text", value: freeText });
  }

  return rules;
}

/**
 * Serialize a list of visual rules back into a SuperMail search query string.
 * Skips incomplete rules with empty values so the query remains valid.
 */
export function serializeRulesToQuery(rules: QueryRule[]): string {
  const parts: string[] = [];

  for (const rule of rules) {
    const trimmed = rule.value.trim();
    switch (rule.type) {
      case "from":
        if (trimmed) parts.push(`from:${quoteIfNeeded(trimmed)}`);
        break;
      case "to":
        if (trimmed) parts.push(`to:${quoteIfNeeded(trimmed)}`);
        break;
      case "subject":
        if (trimmed) parts.push(`subject:${quoteIfNeeded(trimmed)}`);
        break;
      case "label":
        if (trimmed) parts.push(`label:${quoteIfNeeded(trimmed)}`);
        break;
      case "status":
        if (trimmed === "unread" || trimmed === "read" || trimmed === "starred") {
          parts.push(`is:${trimmed}`);
        }
        break;
      case "hasAttachment":
        parts.push("has:attachment");
        break;
      case "after": {
        const formatted = formatDateForQuery(trimmed);
        if (formatted) parts.push(`after:${formatted}`);
        break;
      }
      case "before": {
        const formatted = formatDateForQuery(trimmed);
        if (formatted) parts.push(`before:${formatted}`);
        break;
      }
      case "text":
        if (trimmed) parts.push(trimmed);
        break;
    }
  }

  return parts.join(" ");
}

export const FILTER_RULE_TYPES: QueryRuleType[] = [
  "from",
  "to",
  "subject",
  "text",
  "hasAttachment",
];

/**
 * Format a single rule for compact chip display (e.g. in the smart folder or filter list).
 */
export function formatRuleChip(
  rule: QueryRule,
  labelOverrides?: Partial<Record<QueryRuleType, string>>,
): { label: string; value: string } {
  const override = labelOverrides?.[rule.type];
  switch (rule.type) {
    case "from":
      return { label: override ?? "From", value: rule.value };
    case "to":
      return { label: override ?? "To", value: rule.value };
    case "subject":
      return { label: override ?? "Subject", value: rule.value };
    case "label":
      return { label: override ?? "Label", value: rule.value };
    case "status": {
      const match = STATUS_OPTIONS.find((o) => o.value === rule.value);
      return { label: override ?? "Is", value: match?.label ?? rule.value };
    }
    case "hasAttachment":
      return { label: override ?? "Has", value: "Attachment" };
    case "after": {
      const rel = RELATIVE_DATE_OPTIONS.find((o) => o.value === rule.value);
      return { label: override ?? "After", value: rel?.label ?? rule.value };
    }
    case "before": {
      const rel = RELATIVE_DATE_OPTIONS.find((o) => o.value === rule.value);
      return { label: override ?? "Before", value: rel?.label ?? rule.value };
    }
    case "text":
      return { label: override ?? "Contains", value: rule.value };
  }
}

/**
 * Convert structured FilterCriteria into a canonical query string for the visual builder.
 */
export function filterCriteriaToQuery(criteria: FilterCriteria): string {
  const rules: QueryRule[] = [];
  if (criteria.from?.trim()) {
    rules.push({ id: createRuleId(), type: "from", value: criteria.from.trim() });
  }
  if (criteria.to?.trim()) {
    rules.push({ id: createRuleId(), type: "to", value: criteria.to.trim() });
  }
  if (criteria.subject?.trim()) {
    rules.push({ id: createRuleId(), type: "subject", value: criteria.subject.trim() });
  }
  if (criteria.body?.trim()) {
    rules.push({ id: createRuleId(), type: "text", value: criteria.body.trim() });
  }
  if (criteria.hasAttachment) {
    rules.push({ id: createRuleId(), type: "hasAttachment", value: "attachment" });
  }
  return serializeRulesToQuery(rules);
}

/**
 * Convert a query string produced by the visual builder back into FilterCriteria.
 */
export function queryToFilterCriteria(query: string): FilterCriteria {
  const rules = parseQueryToRules(query);
  const criteria: FilterCriteria = {};
  const bodyParts: string[] = [];

  for (const rule of rules) {
    const trimmed = rule.value.trim();
    switch (rule.type) {
      case "from":
        if (trimmed) criteria.from = trimmed;
        break;
      case "to":
        if (trimmed) criteria.to = trimmed;
        break;
      case "subject":
        if (trimmed) criteria.subject = trimmed;
        break;
      case "text":
        if (trimmed) bodyParts.push(trimmed);
        break;
      case "hasAttachment":
        criteria.hasAttachment = true;
        break;
    }
  }

  if (bodyParts.length > 0) {
    criteria.body = bodyParts.join(" ");
  }

  return criteria;
}

/**
 * Pick a sensible default rule type when adding a new condition row,
 * avoiding duplicates of single-valued operators where possible.
 */
export function pickNextRuleType(
  existing: QueryRule[],
  allowedTypes?: QueryRuleType[],
): QueryRuleType {
  const allowedSet = allowedTypes ? new Set(allowedTypes) : null;
  const used = new Set(existing.map((r) => r.type));
  const preferredOrder: QueryRuleType[] = [
    "from",
    "status",
    "subject",
    "hasAttachment",
    "after",
    "label",
    "to",
    "before",
    "text",
  ];
  const candidates = allowedSet
    ? preferredOrder.filter((t) => allowedSet.has(t))
    : preferredOrder;
  return candidates.find((t) => !used.has(t)) ?? candidates[0] ?? "text";
}
