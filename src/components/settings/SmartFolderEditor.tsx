import { useState, useEffect, useCallback, useMemo } from "react";
import { Trash2, Pencil } from "lucide-react";
import { subscribeToSyncedMailRules } from "@/services/db/mailRuleChanges";
import { getLabelsForAccount, type DbLabel } from "@/services/db/labels";
import { useAccountStore } from "@/stores/accountStore";
import {
  getSmartFolders,
  insertSmartFolder,
  updateSmartFolder,
  deleteSmartFolder,
  type DbSmartFolder,
} from "@/services/db/smartFolders";
import { useSmartFolderStore } from "@/stores/smartFolderStore";
import { SmartFolderQueryBuilder, SmartFolderQueryChips } from "./SmartFolderQueryBuilder";

export function SmartFolderEditor() {
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const reloadStore = useSmartFolderStore((s) => s.loadFolders);
  const [folders, setFolders] = useState<DbSmartFolder[]>([]);
  const [labels, setLabels] = useState<DbLabel[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  const labelNames = useMemo(() => labels.map((l) => l.name), [labels]);

  // Form state
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [icon, setIcon] = useState("Search");
  const [color, setColor] = useState("");

  const loadFolders = useCallback(async () => {
    if (!activeAccountId) return;
    const f = await getSmartFolders(activeAccountId);
    setFolders(f.filter((folder) => folder.account_id === activeAccountId));
  }, [activeAccountId]);

  useEffect(() => {
    loadFolders();
    if (activeAccountId) {
      getLabelsForAccount(activeAccountId)
        .then((l) => setLabels(l))
        .catch(() => setLabels([]));
    } else {
      setLabels([]);
    }
    return subscribeToSyncedMailRules("smartFolder", activeAccountId, loadFolders);
  }, [activeAccountId, loadFolders]);

  const resetForm = useCallback(() => {
    setName("");
    setQuery("");
    setIcon("Search");
    setColor("");
    setEditingId(null);
    setShowForm(false);
  }, []);

  const handleSave = useCallback(async () => {
    if (!activeAccountId || !name.trim() || !query.trim()) return;

    if (editingId) {
      await updateSmartFolder(editingId, {
        name: name.trim(),
        query: query.trim(),
        icon: icon.trim() || "Search",
        color: color.trim() || undefined,
      });
    } else {
      await insertSmartFolder({
        name: name.trim(),
        query: query.trim(),
        accountId: activeAccountId,
        icon: icon.trim() || "Search",
        color: color.trim() || undefined,
      });
    }

    resetForm();
    await loadFolders();
    await reloadStore(useAccountStore.getState().activeAccountId ?? undefined);
  }, [activeAccountId, name, query, icon, color, editingId, resetForm, loadFolders, reloadStore]);

  const handleEdit = useCallback((folder: DbSmartFolder) => {
    setEditingId(folder.id);
    setName(folder.name);
    setQuery(folder.query);
    setIcon(folder.icon);
    setColor(folder.color ?? "");
    setShowForm(true);
  }, []);

  const handleDelete = useCallback(async (id: string) => {
    await deleteSmartFolder(id);
    if (editingId === id) resetForm();
    await loadFolders();
    await reloadStore(useAccountStore.getState().activeAccountId ?? undefined);
  }, [editingId, resetForm, loadFolders, reloadStore]);

  return (
    <div className="space-y-3">
      {folders.map((folder) => (
        <div
          key={folder.id}
          className="flex items-center justify-between py-2 px-3 bg-bg-secondary rounded-md"
        >
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-text-primary flex items-center gap-2">
              {folder.name}
              {folder.is_default === 1 && (
                <span className="text-[0.625rem] bg-accent/15 text-accent px-1.5 py-0.5 rounded">
                  Default
                </span>
              )}
            </div>
            <SmartFolderQueryChips query={folder.query} />
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => handleEdit(folder)}
              className="p-1 text-text-tertiary hover:text-text-primary"
              title="Edit"
            >
              <Pencil size={13} />
            </button>
            {folder.is_default !== 1 && (
              <button
                onClick={() => handleDelete(folder.id)}
                className="p-1 text-text-tertiary hover:text-danger"
                title="Delete"
              >
                <Trash2 size={13} />
              </button>
            )}
          </div>
        </div>
      ))}

      {showForm ? (
        <div className="border border-border-primary rounded-md p-3 space-y-3">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Folder name"
            className="w-full px-3 py-1.5 bg-bg-tertiary border border-border-primary rounded text-sm text-text-primary outline-none focus:border-accent"
          />
          <SmartFolderQueryBuilder
            value={query}
            onChange={setQuery}
            availableLabels={labelNames}
          />
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="text-xs text-text-secondary block mb-1">
                Icon name
              </label>
              <input
                type="text"
                value={icon}
                onChange={(e) => setIcon(e.target.value)}
                placeholder="Search"
                className="w-full px-3 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
              />
              <p className="text-[0.625rem] text-text-tertiary mt-0.5">
                Search, MailOpen, Paperclip, Star, FolderSearch, Inbox, Clock, Tag
              </p>
            </div>
            <div className="flex-1">
              <label className="text-xs text-text-secondary block mb-1">
                Color (optional)
              </label>
              <input
                type="text"
                value={color}
                onChange={(e) => setColor(e.target.value)}
                placeholder="#188038"
                className="w-full px-3 py-1 bg-bg-tertiary border border-border-primary rounded text-xs text-text-primary outline-none focus:border-accent"
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={handleSave}
              disabled={!name.trim() || !query.trim()}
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
        <button
          onClick={() => setShowForm(true)}
          className="text-xs text-accent hover:text-accent-hover"
        >
          + Add smart folder
        </button>
      )}
    </div>
  );
}
