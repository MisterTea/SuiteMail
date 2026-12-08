import { describe, it, expect } from "vitest";
import {
  parseQueryToRules,
  serializeRulesToQuery,
  formatRuleChip,
  pickNextRuleType,
  filterCriteriaToQuery,
  queryToFilterCriteria,
  FILTER_RULE_TYPES,
  type QueryRule,
} from "./queryRules";

describe("parseQueryToRules", () => {
  it("returns empty array for blank query", () => {
    expect(parseQueryToRules("")).toEqual([]);
    expect(parseQueryToRules("   ")).toEqual([]);
  });

  it("parses status, attachment, and dynamic date tokens", () => {
    const rules = parseQueryToRules("is:starred has:attachment after:__LAST_7_DAYS__");
    expect(rules.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "status", value: "starred" },
      { type: "hasAttachment", value: "attachment" },
      { type: "after", value: "__LAST_7_DAYS__" },
    ]);
  });

  it("parses quoted values and free text", () => {
    const rules = parseQueryToRules(
      'from:alice@example.com subject:"quarterly report" label:"Work Stuff" urgent',
    );
    expect(rules.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "from", value: "alice@example.com" },
      { type: "subject", value: "quarterly report" },
      { type: "label", value: "Work Stuff" },
      { type: "text", value: "urgent" },
    ]);
  });

  it("normalizes exact dates to YYYY-MM-DD for HTML date inputs", () => {
    const rules = parseQueryToRules("after:2025/3/5 before:2025-12-01");
    expect(rules.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "after", value: "2025-03-05" },
      { type: "before", value: "2025-12-01" },
    ]);
  });
});

describe("serializeRulesToQuery", () => {
  it("serializes rules back to canonical query syntax", () => {
    const rules: QueryRule[] = [
      { id: "1", type: "status", value: "unread" },
      { id: "2", type: "from", value: "boss@company.com" },
      { id: "3", type: "subject", value: "project update" },
      { id: "4", type: "hasAttachment", value: "attachment" },
      { id: "5", type: "after", value: "__LAST_30_DAYS__" },
      { id: "6", type: "before", value: "2026-01-15" },
      { id: "7", type: "text", value: "invoice" },
    ];

    expect(serializeRulesToQuery(rules)).toBe(
      'is:unread from:boss@company.com subject:"project update" has:attachment after:__LAST_30_DAYS__ before:2026/01/15 invoice',
    );
  });

  it("skips incomplete rules with empty values", () => {
    const rules: QueryRule[] = [
      { id: "1", type: "status", value: "unread" },
      { id: "2", type: "from", value: "   " },
      { id: "3", type: "subject", value: "" },
    ];

    expect(serializeRulesToQuery(rules)).toBe("is:unread");
  });

  it("round-trips default smart folder queries", () => {
    const defaults = [
      "is:unread",
      "has:attachment",
      "is:starred after:__LAST_7_DAYS__",
    ];

    for (const q of defaults) {
      expect(serializeRulesToQuery(parseQueryToRules(q))).toBe(q);
    }
  });
});

describe("formatRuleChip", () => {
  it("formats relative dates and status nicely", () => {
    expect(formatRuleChip({ id: "1", type: "status", value: "starred" })).toEqual({
      label: "Is",
      value: "Starred",
    });
    expect(formatRuleChip({ id: "2", type: "after", value: "__LAST_7_DAYS__" })).toEqual({
      label: "After",
      value: "Last 7 days",
    });
    expect(formatRuleChip({ id: "3", type: "hasAttachment", value: "attachment" })).toEqual({
      label: "Has",
      value: "Attachment",
    });
  });
});

describe("pickNextRuleType", () => {
  it("avoids already-used rule types", () => {
    expect(pickNextRuleType([])).toBe("from");
    expect(pickNextRuleType([{ id: "1", type: "from", value: "a" }])).toBe("status");
  });

  it("respects allowedTypes for filters", () => {
    expect(
      pickNextRuleType([{ id: "1", type: "from", value: "a" }], FILTER_RULE_TYPES),
    ).toBe("subject");
  });
});

describe("filterCriteriaToQuery / queryToFilterCriteria", () => {
  it("round-trips full FilterCriteria", () => {
    const criteria = {
      from: "boss@corp.com",
      to: "team@corp.com",
      subject: "quarterly review",
      body: "action items",
      hasAttachment: true,
    };

    const query = filterCriteriaToQuery(criteria);
    expect(query).toBe(
      'from:boss@corp.com to:team@corp.com subject:"quarterly review" action items has:attachment',
    );
    expect(queryToFilterCriteria(query)).toEqual(criteria);
  });

  it("ignores non-filter operators when converting to FilterCriteria", () => {
    expect(
      queryToFilterCriteria("is:unread from:alice after:__LAST_7_DAYS__ urgent"),
    ).toEqual({
      from: "alice",
      body: "urgent",
    });
  });
});
