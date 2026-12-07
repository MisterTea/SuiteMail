import { ChevronDown, ChevronUp, RotateCcw } from "lucide-react";
import {
  DEFAULT_MESSAGE_ACTION_LAYOUT,
  MESSAGE_ACTIONS,
  TOP_BAR_LIMIT,
  type MessageActionId,
  type MessageActionLayout,
} from "@/constants/messageActions";
import { useUIStore } from "@/stores/uiStore";
import { SettingsTray } from "./SettingsTray";

const reorderButton = "flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-bg-hover disabled:opacity-25";

export function MessageTopBarSettings() {
  const layout = useUIStore((s) => s.messageActionLayout);
  const save = useUIStore((s) => s.setMessageActionLayout);
  const { topBar, more } = layout;
  const isDefault = topBar.join() === DEFAULT_MESSAGE_ACTION_LAYOUT.topBar.join()
    && more.join() === DEFAULT_MESSAGE_ACTION_LAYOUT.more.join();

  function reorder(section: keyof MessageActionLayout, index: number, offset: -1 | 1) {
    const items = [...layout[section]];
    const target = index + offset;
    if (target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target]!, items[index]!];
    save({ ...layout, [section]: items });
  }

  function changePlacement(id: MessageActionId, inTopBar: boolean) {
    if (inTopBar) {
      save({ topBar: topBar.filter((item) => item !== id), more: [id, ...more] });
      return;
    }
    const nextTopBar = [...topBar, id];
    const displaced = nextTopBar.length > TOP_BAR_LIMIT ? nextTopBar.splice(TOP_BAR_LIMIT - 1, 1) : [];
    save({ topBar: nextTopBar, more: [...displaced, ...more.filter((item) => item !== id)] });
  }

  return (
    <SettingsTray title="Top bar">
      <p className="py-2 text-sm text-text-secondary">
        Choose up to five actions for the phone message reader. When the bar is full, adding an action moves the last one to More.
      </p>
      <h3 className="px-1 py-2 text-xs font-semibold text-text-secondary">Visible in the top bar</h3>
      <ul aria-label="Message action order" className="space-y-1">
        {[...topBar, null, ...more].map((id, position) => {
          if (id === null) {
            return (
              <li key="more-divider" className="mt-2 border-t border-border-primary px-1 pt-2 text-xs font-semibold text-text-secondary">
                <h3>In the More menu</h3>
              </li>
            );
          }
          const inTopBar = position < topBar.length;
          const section = inTopBar ? "topBar" : "more";
          const index = inTopBar ? position : position - topBar.length - 1;
          const { label, icon: Icon } = MESSAGE_ACTIONS[id];
          return (
            <li key={id} className="flex min-w-0 items-center gap-1 rounded-md px-1 text-sm text-text-primary">
              <Icon size={16} className="shrink-0" aria-hidden="true" />
              <span className="mr-auto min-w-0 pl-1">{label}</span>
              <button type="button" className={reorderButton} aria-label={`Move ${label} up`}
                disabled={index === 0} onClick={() => reorder(section, index, -1)}>
                <ChevronUp size={16} aria-hidden="true" />
              </button>
              <button type="button" className={reorderButton} aria-label={`Move ${label} down`}
                disabled={index === layout[section].length - 1} onClick={() => reorder(section, index, 1)}>
                <ChevronDown size={16} aria-hidden="true" />
              </button>
              <button type="button" className="min-h-9 w-[5.5rem] shrink-0 rounded-md text-xs font-medium text-accent hover:bg-accent/10"
                aria-label={`Move ${label} to ${inTopBar ? "More" : "the top bar"}`}
                onClick={() => changePlacement(id, inTopBar)}>
                {inTopBar ? "To More" : "To top bar"}
              </button>
            </li>
          );
        })}
      </ul>
      {!isDefault && (
        <button type="button" className="mt-2 flex min-h-9 items-center gap-1.5 px-1 text-xs text-accent hover:text-accent-hover"
          onClick={() => save(DEFAULT_MESSAGE_ACTION_LAYOUT)}>
          <RotateCcw size={12} aria-hidden="true" />
          Reset to defaults
        </button>
      )}
    </SettingsTray>
  );
}
