import { useNativePhone } from "@/hooks/useNativePhone";
import { useState, useEffect, useCallback, useMemo } from "react";
import { Trash2, Pencil, Sparkles } from "lucide-react";
import { AiFilterSuggestModal } from "./AiFilterSuggestModal";
import { TextField } from "@/components/ui/TextField";
import { useAccountStore } from "@/stores/accountStore";
import { getLabelsForAccount, type DbLabel } from "@/services/db/labels";
import {
  getFiltersForAccount,
  insertFilter,
  updateFilter,
  deleteFilter,
  addFilterChangeListener,
  type DbFilterRule,
  type FilterCriteria,
  type FilterActions,
} from "@/services/db/filters";
import {
  FILTER_RULE_TYPES,
  filterCriteriaToQuery,
  queryToFilterCriteria,
} from "@/services/search/queryRules";
import {
  SmartFolderQueryBuilder,
  SmartFolderQueryChips,
} from "./SmartFolderQueryBuilder";

export function FilterEditor() {
  const androidMobile = useNativePhone();
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const [filters, setFilters] = useState<DbFilterRule[]>([]);
  const [labels, setLabels] = useState<DbLabel[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  const [createMode, setCreateMode] = useState<"ai" | "manual" | null>(null);

  // Form state
  const [name, setName] = useState("");
  const [criteriaQuery, setCriteriaQuery] = useState("");
  const [actionLabel, setActionLabel] = useState("");
  const [actionArchive, setActionArchive] = useState(false);
  const [actionStar, setActionStar] = useState(false);
  const [actionMarkRead, setActionMarkRead] = useState(false);
  const [actionTrash, setActionTrash] = useState(false);

  const loadFilters = useCallback(async () => {
    if (!activeAccountId) return;
    const f = await getFiltersForAccount(activeAccountId);
    setFilters(f);
  }, [activeAccountId]);

  useEffect(() => {
    if (!activeAccountId) return;
    loadFilters();
    getLabelsForAccount(activeAccountId).then((l) =>
      setLabels(l.filter((lb) => lb.type === "user")),
    );

    const unsubscribe = addFilterChangeListener((event) => {
      if (event.accountId === activeAccountId) {
        loadFilters();
      }
    });

    return () => {
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadFilters is stable, only re-run on activeAccountId change
  }, [activeAccountId]);

  const resetForm = useCallback(() => {
    setName("");
    setCriteriaQuery("");
    setActionLabel("");
    setActionArchive(false);
    setActionStar(false);
    setActionMarkRead(false);
    setActionTrash(false);
    setEditingId(null);
    setShowForm(false);
  }, []);

  const buildCriteria = (): FilterCriteria => queryToFilterCriteria(criteriaQuery);

  const buildActions = (): FilterActions => {
    const a: FilterActions = {};
    if (actionLabel) a.applyLabel = actionLabel;
    if (actionArchive) a.archive = true;
    if (actionStar) a.star = true;
    if (actionMarkRead) a.markRead = true;
    if (actionTrash) a.trash = true;
    return a;
  };

  const handleSave = useCallback(async () => {
    if (!activeAccountId || !name.trim()) return;
    const criteria = buildCriteria();
    const actions = buildActions();

    if (editingId) {
      await updateFilter(editingId, { name: name.trim(), criteria, actions });
    } else {
      await insertFilter({
        accountId: activeAccountId,
        name: name.trim(),
        criteria,
        actions,
      });
    }

    resetForm();
    await loadFilters();
  }, [activeAccountId, name, editingId, resetForm, loadFilters, criteriaQuery, actionLabel, actionArchive, actionStar, actionMarkRead, actionTrash]);

  const handleEdit = useCallback((filter: DbFilterRule) => {
    setEditingId(filter.id);
    setName(filter.name);

    let criteria: FilterCriteria = {};
    let actions: FilterActions = {};
    try { criteria = JSON.parse(filter.criteria_json); } catch { /* empty */ }
    try { actions = JSON.parse(filter.actions_json); } catch { /* empty */ }

    setCriteriaQuery(filterCriteriaToQuery(criteria));
    setActionLabel(actions.applyLabel ?? "");
    setActionArchive(actions.archive ?? false);
    setActionStar(actions.star ?? false);
    setActionMarkRead(actions.markRead ?? false);
    setActionTrash(actions.trash ?? false);
    setShowForm(true);
  }, []);

  const handleDelete = useCallback(async (id: string) => {
    await deleteFilter(id);
    if (editingId === id) resetForm();
    await loadFilters();
  }, [editingId, resetForm, loadFilters]);

  const handleToggleEnabled = useCallback(async (filter: DbFilterRule) => {
    await updateFilter(filter.id, { isEnabled: filter.is_enabled !== 1 });
    await loadFilters();
  }, [loadFilters]);

  const filterQueries = useMemo(() => {
    const map = new Map<string, { query: string; invalid?: boolean }>();
    for (const filter of filters) {
      try {
        const c = JSON.parse(filter.criteria_json) as FilterCriteria;
        map.set(filter.id, { query: filterCriteriaToQuery(c) });
      } catch {
        map.set(filter.id, { query: "", invalid: true });
      }
    }
    return map;
  }, [filters]);

  return (
    <div className="space-y-3">
      {filters.map((filter) => (
        <div
          key={filter.id}
          className="flex items-center justify-between py-2 px-3 bg-bg-secondary rounded-md"
        >
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-text-primary flex items-center gap-2">
              {filter.name}
              {filter.is_enabled !== 1 && (
                <span className="text-[0.625rem] bg-bg-tertiary text-text-tertiary px-1.5 py-0.5 rounded">
                  Disabled
                </span>
              )}
            </div>
            <SmartFolderQueryChips
              query={filterQueries.get(filter.id)?.query ?? ""}
              fieldLabelOverrides={{ text: "Body" }}
              emptyText={
                filterQueries.get(filter.id)?.invalid ? "Invalid criteria" : "No criteria"
              }
            />
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => handleToggleEnabled(filter)}
              role="switch"
              aria-checked={filter.is_enabled === 1}
              className="inline-flex shrink-0 items-center justify-center"
              title={filter.is_enabled === 1 ? "Disable" : "Enable"}
            >
              <span aria-hidden="true" className={`w-8 h-4 rounded-full transition-colors relative ${
                filter.is_enabled === 1 ? "bg-accent" : "bg-bg-tertiary"
              }`}>
                <span
                  className={`absolute top-0.5 left-0.5 w-3 h-3 bg-white rounded-full transition-transform shadow ${
                    filter.is_enabled === 1 ? "translate-x-4" : ""
                  }`}
                />

              </span>
            </button>
            <button
              onClick={() => handleEdit(filter)}
              className="p-1 text-text-tertiary hover:text-text-primary"
            >
              <Pencil size={13} />
            </button>
            <button
              onClick={() => handleDelete(filter.id)}
              className="p-1 text-text-tertiary hover:text-danger"
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      ))}

      {showForm ? (
        <div className="border border-border-primary rounded-md p-3 space-y-3">
          <TextField
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Filter name"
          />

          <SmartFolderQueryBuilder
            value={criteriaQuery}
            onChange={setCriteriaQuery}
            allowedTypes={FILTER_RULE_TYPES}
            fieldLabelOverrides={{ text: "Body contains" }}
            emptyHint="Add conditions to define which emails this filter matches."
            rawPlaceholder="e.g. from:boss@corp.com subject:invoice has:attachment"
            rawHelpText="Operators: from:, to:, subject:, has:attachment, plus body keywords"
          />

          <div>
            <div className="text-xs font-medium text-text-secondary mb-1.5">Actions</div>
            <div className="space-y-1.5">
              {labels.length > 0 && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-text-secondary w-20">Apply label</span>
                  <select
                    value={actionLabel}
                    onChange={(e) => setActionLabel(e.target.value)}
                    className="flex-1 bg-bg-tertiary text-text-primary text-xs px-2 py-1 rounded border border-border-primary"
                  >
                    <option value="">None</option>
                    {labels.map((l) => (
                      <option key={l.id} value={l.id}>{l.name}</option>
                    ))}
                  </select>
                </div>
              )}
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input type="checkbox" checked={actionArchive} onChange={(e) => setActionArchive(e.target.checked)} className="rounded" />
                  Archive
                </label>
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input type="checkbox" checked={actionStar} onChange={(e) => setActionStar(e.target.checked)} className="rounded" />
                  Star
                </label>
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input type="checkbox" checked={actionMarkRead} onChange={(e) => setActionMarkRead(e.target.checked)} className="rounded" />
                  Mark as read
                </label>
                <label className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input type="checkbox" checked={actionTrash} onChange={(e) => setActionTrash(e.target.checked)} className="rounded" />
                  Trash
                </label>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={handleSave}
              disabled={!name.trim()}
              className="px-3 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50"
            >
              {editingId ? "Update" : "Save"}
            </button>
            <button
              onClick={resetForm}
              className="px-3 py-1.5 text-xs text-text-secondary hover:text-text-primary rounded-md transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className={androidMobile ? "flex flex-col gap-3" : "flex items-center gap-3"}>
          <button
            onClick={() => setCreateMode("manual")}
            className={androidMobile ? "min-h-12 w-full px-4 text-base text-accent border border-border-primary rounded-lg text-left" : "text-xs text-accent hover:text-accent-hover font-medium"}
          >
            {androidMobile ? "Create filter manually" : "+ Add filter"}
          </button>
          {!androidMobile && <span className="text-border-primary text-xs">|</span>}
          <button
            onClick={() => setCreateMode("ai")}
            className={androidMobile ? "min-h-12 w-full px-4 text-base text-accent border border-border-primary rounded-lg flex items-center gap-2" : "text-xs text-accent hover:text-accent-hover flex items-center gap-1 font-medium"}
          >
            <Sparkles size={13} />
            Create filter with AI
          </button>
        </div>
      )}
      {createMode && (
        <AiFilterSuggestModal
          isOpen
          initialMode={createMode}
          accountId={activeAccountId ?? undefined}
          onClose={() => setCreateMode(null)}
          onFilterAdded={() => { void loadFilters(); }}
        />
      )}
    </div>
  );
}
