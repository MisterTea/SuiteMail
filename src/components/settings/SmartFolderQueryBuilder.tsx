import { useState, useEffect, useRef, useCallback } from "react";
import { Plus, X, SlidersHorizontal, Code2, Paperclip } from "lucide-react";
import {
  parseQueryToRules,
  serializeRulesToQuery,
  formatRuleChip,
  createRuleId,
  getDefaultValueForRuleType,
  isRelativeDateToken,
  pickNextRuleType,
  RULE_TYPE_OPTIONS,
  STATUS_OPTIONS,
  RELATIVE_DATE_OPTIONS,
  type QueryRule,
  type QueryRuleType,
} from "@/services/search/queryRules";

export interface QuickStarterOption {
  label: string;
  type: QueryRuleType;
  value: string;
}

interface SmartFolderQueryBuilderProps {
  value: string;
  onChange: (nextQuery: string) => void;
  availableLabels?: string[];
  allowedTypes?: QueryRuleType[];
  fieldLabelOverrides?: Partial<Record<QueryRuleType, string>>;
  quickStarters?: QuickStarterOption[];
  emptyHint?: string;
  rawPlaceholder?: string;
  rawHelpText?: string;
}

function getTodayIsoDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const DEFAULT_QUICK_STARTERS: QuickStarterOption[] = [
  { label: "Unread", type: "status", value: "unread" },
  { label: "Starred", type: "status", value: "starred" },
  { label: "Has attachment", type: "hasAttachment", value: "attachment" },
  { label: "Last 7 days", type: "after", value: "__LAST_7_DAYS__" },
  { label: "From…", type: "from", value: "" },
  { label: "Subject…", type: "subject", value: "" },
  { label: "Body…", type: "text", value: "" },
];

export function SmartFolderQueryBuilder({
  value,
  onChange,
  availableLabels = [],
  allowedTypes,
  fieldLabelOverrides,
  quickStarters,
  emptyHint = "Add conditions to define which emails appear in this smart folder.",
  rawPlaceholder = "Search query (e.g. is:unread from:boss after:__LAST_7_DAYS__)",
  rawHelpText = "Operators: from:, to:, subject:, label:, is:unread|read|starred, has:attachment, after:, before: (supports __TODAY__, __LAST_7_DAYS__, __LAST_30_DAYS__)",
}: SmartFolderQueryBuilderProps) {
  const [mode, setMode] = useState<"visual" | "raw">("visual");
  const [rules, setRules] = useState<QueryRule[]>(() => parseQueryToRules(value));
  const lastEmittedRef = useRef<string>(value);

  const visibleRuleOptions = allowedTypes
    ? RULE_TYPE_OPTIONS.filter((opt) => allowedTypes.includes(opt.value))
    : RULE_TYPE_OPTIONS;

  const visibleStarters = quickStarters
    ? quickStarters
    : allowedTypes
      ? DEFAULT_QUICK_STARTERS.filter((s) => allowedTypes.includes(s.type))
      : DEFAULT_QUICK_STARTERS.slice(0, 5);

  // Sync external value changes (e.g. opening a different folder for editing)
  useEffect(() => {
    if (value !== lastEmittedRef.current) {
      lastEmittedRef.current = value;
      setRules(parseQueryToRules(value));
    }
  }, [value]);

  const commitRules = useCallback(
    (nextRules: QueryRule[]) => {
      setRules(nextRules);
      const serialized = serializeRulesToQuery(nextRules);
      lastEmittedRef.current = serialized;
      onChange(serialized);
    },
    [onChange],
  );

  const handleAddRule = useCallback(
    (preset?: { type: QueryRuleType; value: string }) => {
      const type = preset?.type ?? pickNextRuleType(rules, allowedTypes);
      const initialValue =
        preset !== undefined
          ? preset.value
          : getDefaultValueForRuleType(type, availableLabels);
      commitRules([...rules, { id: createRuleId(), type, value: initialValue }]);
    },
    [rules, allowedTypes, availableLabels, commitRules],
  );

  const handleRemoveRule = useCallback(
    (id: string) => {
      commitRules(rules.filter((r) => r.id !== id));
    },
    [rules, commitRules],
  );

  const handleChangeType = useCallback(
    (id: string, nextType: QueryRuleType) => {
      commitRules(
        rules.map((r) =>
          r.id === id
            ? {
                ...r,
                type: nextType,
                value: getDefaultValueForRuleType(nextType, availableLabels),
              }
            : r,
        ),
      );
    },
    [rules, availableLabels, commitRules],
  );

  const handleChangeValue = useCallback(
    (id: string, nextValue: string) => {
      commitRules(rules.map((r) => (r.id === id ? { ...r, value: nextValue } : r)));
    },
    [rules, commitRules],
  );

  const handleSwitchMode = useCallback(
    (nextMode: "visual" | "raw") => {
      if (nextMode === "visual") {
        setRules(parseQueryToRules(value));
        lastEmittedRef.current = value;
      }
      setMode(nextMode);
    },
    [value],
  );

  const handleRawChange = useCallback(
    (raw: string) => {
      lastEmittedRef.current = raw;
      onChange(raw);
    },
    [onChange],
  );

  return (
    <div className="space-y-2">
      {/* Header bar with mode toggle */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-text-secondary">
          {mode === "visual" ? "Match all of the following" : "Raw search query"}
        </span>
        <div
          className="inline-flex rounded-md border border-border-primary bg-bg-tertiary p-0.5 text-[0.6875rem]"
          role="tablist"
          aria-label="Query editor mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "visual"}
            onClick={() => handleSwitchMode("visual")}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors ${
              mode === "visual"
                ? "bg-bg-primary text-text-primary shadow-xs font-medium"
                : "text-text-tertiary hover:text-text-primary"
            }`}
          >
            <SlidersHorizontal size={11} />
            Visual
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "raw"}
            onClick={() => handleSwitchMode("raw")}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors ${
              mode === "raw"
                ? "bg-bg-primary text-text-primary shadow-xs font-medium"
                : "text-text-tertiary hover:text-text-primary"
            }`}
          >
            <Code2 size={11} />
            Raw
          </button>
        </div>
      </div>

      {mode === "visual" ? (
        <div className="space-y-2">
          {rules.length === 0 ? (
            <div className="rounded-md border border-dashed border-border-primary bg-bg-secondary/40 px-3 py-2.5 space-y-2">
              <p className="text-xs text-text-tertiary">{emptyHint}</p>
              <div className="flex flex-wrap gap-1.5">
                {visibleStarters.map((starter) => (
                  <button
                    key={starter.label}
                    type="button"
                    onClick={() => handleAddRule({ type: starter.type, value: starter.value })}
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md bg-bg-tertiary hover:bg-bg-hover text-text-secondary hover:text-text-primary border border-border-primary transition-colors"
                  >
                    <Plus size={11} />
                    {starter.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              {rules.map((rule, index) => (
                <div
                  key={rule.id}
                  className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 p-1.5 rounded-md bg-bg-secondary/70 border border-border-primary"
                >
                  {index > 0 && (
                    <span className="text-[0.625rem] font-semibold uppercase tracking-wider text-text-tertiary px-1 select-none">
                      AND
                    </span>
                  )}

                  {/* Field selector */}
                  <select
                    aria-label="Condition field"
                    value={rule.type}
                    onChange={(e) => handleChangeType(rule.id, e.target.value as QueryRuleType)}
                    className="px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent shrink-0"
                  >
                    {visibleRuleOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {fieldLabelOverrides?.[opt.value] ?? opt.label}
                      </option>
                    ))}
                  </select>

                  {/* Dynamic value control */}
                  <RuleValueInput
                    rule={rule}
                    availableLabels={availableLabels}
                    fieldLabelOverrides={fieldLabelOverrides}
                    onChange={(nextVal) => handleChangeValue(rule.id, nextVal)}
                  />

                  {/* Remove row */}
                  <button
                    type="button"
                    onClick={() => handleRemoveRule(rule.id)}
                    className="p-1 text-text-tertiary hover:text-danger transition-colors ml-auto shrink-0"
                    title="Remove condition"
                    aria-label="Remove condition"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Add condition button */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => handleAddRule()}
              className="inline-flex items-center gap-1 text-xs text-accent hover:text-accent-hover font-medium"
            >
              <Plus size={13} />
              Add condition
            </button>
          </div>

          {/* Live query string preview */}
          {value.trim() && (
            <div
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-bg-tertiary/70 border border-border-primary/60 text-[0.6875rem]"
              data-testid="smart-folder-query-preview"
            >
              <span className="text-text-tertiary shrink-0">Query:</span>
              <code className="font-mono text-text-secondary truncate" title={value}>
                {value}
              </code>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <input
            type="text"
            value={value}
            onChange={(e) => handleRawChange(e.target.value)}
            placeholder={rawPlaceholder}
            aria-label="Raw search query"
            className="w-full px-3 py-1.5 bg-bg-tertiary border border-border-primary rounded text-sm font-mono text-text-primary outline-none focus:border-accent"
          />
          <p className="text-[0.625rem] text-text-tertiary">{rawHelpText}</p>
        </div>
      )}
    </div>
  );
}

interface RuleValueInputProps {
  rule: QueryRule;
  availableLabels: string[];
  fieldLabelOverrides?: Partial<Record<QueryRuleType, string>>;
  onChange: (nextValue: string) => void;
}

function RuleValueInput({
  rule,
  availableLabels,
  fieldLabelOverrides,
  onChange,
}: RuleValueInputProps) {
  switch (rule.type) {
    case "status":
      return (
        <select
          aria-label="Status value"
          value={rule.value}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
        >
          {STATUS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      );

    case "hasAttachment":
      return (
        <span className="flex-1 min-w-0 inline-flex items-center gap-1.5 px-2 py-1 text-xs text-text-secondary">
          <Paperclip size={12} className="text-text-tertiary shrink-0" />
          Has attachment
        </span>
      );

    case "after":
    case "before": {
      const isRelative = isRelativeDateToken(rule.value);
      const selectValue = isRelative ? rule.value : "__EXACT__";
      return (
        <div className="flex-1 min-w-0 flex items-center gap-1.5">
          <select
            aria-label="Date preset"
            value={selectValue}
            onChange={(e) => {
              const selected = e.target.value;
              if (selected === "__EXACT__") {
                onChange(isRelative ? getTodayIsoDate() : rule.value || getTodayIsoDate());
              } else {
                onChange(selected);
              }
            }}
            className="px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
          >
            {RELATIVE_DATE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            <option value="__EXACT__">Specific date…</option>
          </select>
          {!isRelative && (
            <input
              type="date"
              aria-label="Specific date"
              value={rule.value}
              onChange={(e) => onChange(e.target.value)}
              className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
            />
          )}
        </div>
      );
    }

    case "label": {
      if (availableLabels.length > 0) {
        const hasCurrent = !rule.value || availableLabels.includes(rule.value);
        return (
          <select
            aria-label="Label name"
            value={rule.value}
            onChange={(e) => onChange(e.target.value)}
            className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
          >
            <option value="">Select a label…</option>
            {!hasCurrent && <option value={rule.value}>{rule.value}</option>}
            {availableLabels.map((lbl) => (
              <option key={lbl} value={lbl}>
                {lbl}
              </option>
            ))}
          </select>
        );
      }
      return (
        <input
          type="text"
          aria-label="Label name"
          value={rule.value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Label name"
          className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
        />
      );
    }

    case "from":
    case "to":
      return (
        <input
          type="text"
          aria-label={rule.type === "from" ? "Sender" : "Recipient"}
          value={rule.value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Name or email@example.com"
          className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
        />
      );

    case "subject":
      return (
        <input
          type="text"
          aria-label="Subject contains"
          value={rule.value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Subject contains…"
          className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
        />
      );

    case "text":
      return (
        <input
          type="text"
          aria-label={fieldLabelOverrides?.text ?? "Contains text"}
          value={rule.value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Keywords…"
          className="flex-1 min-w-0 px-2 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
        />
      );
  }
}

/**
 * Compact read-only visual chips representing a smart folder or filter query.
 */
export function SmartFolderQueryChips({
  query,
  fieldLabelOverrides,
  emptyText,
}: {
  query: string;
  fieldLabelOverrides?: Partial<Record<QueryRuleType, string>>;
  emptyText?: string;
}) {
  const rules = parseQueryToRules(query);
  if (rules.length === 0) {
    return (
      <div className="text-xs text-text-tertiary truncate">
        {emptyText ?? query}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1 mt-1" title={query}>
      {rules.map((rule) => {
        const chip = formatRuleChip(rule, fieldLabelOverrides);
        return (
          <span
            key={rule.id}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[0.6875rem] bg-bg-tertiary border border-border-primary/70 text-text-secondary max-w-full"
          >
            <span className="text-text-tertiary font-medium">{chip.label}:</span>
            <span className="truncate">{chip.value}</span>
          </span>
        );
      })}
    </div>
  );
}
