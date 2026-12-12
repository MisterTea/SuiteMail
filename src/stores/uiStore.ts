import { create } from "zustand";
import { setSetting } from "@/services/db/settings";
import type { ColorThemeId } from "@/constants/themes";
import type { CalendarView } from "@/components/calendar/CalendarToolbar";
import type { SyncProgress } from "@/services/gmail/sync";
import { DEFAULT_MESSAGE_ACTION_LAYOUT, MESSAGE_ACTION_LAYOUT_KEY, type MessageActionLayout } from "@/constants/messageActions";
import { isPhoneViewport } from "@/utils/viewport";

export type AccountSyncProgress = SyncProgress & { paused?: true };

export function isSyncInProgress(progress: AccountSyncProgress | null | undefined): boolean {
  return progress !== undefined && !progress?.paused;
}

type Theme = "light" | "dark" | "system";
type ReadingPanePosition = "right" | "bottom" | "hidden";
type ReadFilter = "all" | "read" | "unread";
export type EmailDensity = "compact" | "default" | "spacious";
export type FontScale = "small" | "default" | "large" | "xlarge";
export type InboxViewMode = "unified" | "split";

export interface SidebarNavItem {
  id: string;
  visible: boolean;
}

interface UIState {
  theme: Theme;
  sidebarCollapsed: boolean;
  contactSidebarVisible: boolean;
  readingPanePosition: ReadingPanePosition;
  readFilter: ReadFilter;
  emailListWidth: number;
  emailDensity: EmailDensity;
  fontScale: FontScale;
  colorTheme: ColorThemeId;
  inboxViewMode: InboxViewMode;
  calendarView: CalendarView;
  taskSidebarVisible: boolean;
  sidebarNavConfig: SidebarNavItem[] | null;
  messageActionLayout: MessageActionLayout;
  reduceMotion: boolean;
  isOnline: boolean;
  pendingOpsCount: number;
  accountSyncProgress: Partial<Record<string, AccountSyncProgress | null>>;
  /** Last sync failure for an account, kept until a later cycle saves mail or finishes the first sync. */
  accountSyncError: Partial<Record<string, string>>;
  isSyncingFolder: string | null;
  mobileSidebarOpen: boolean;
  setTheme: (theme: Theme) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  toggleMobileSidebar: () => void;
  toggleContactSidebar: () => void;
  setContactSidebarVisible: (visible: boolean) => void;
  setReadingPanePosition: (position: ReadingPanePosition) => void;
  setReadFilter: (filter: ReadFilter) => void;
  setEmailListWidth: (width: number) => void;
  setEmailDensity: (density: EmailDensity) => void;
  setFontScale: (scale: FontScale) => void;
  setColorTheme: (theme: ColorThemeId) => void;
  setInboxViewMode: (mode: InboxViewMode) => void;
  setCalendarView: (view: CalendarView) => void;
  toggleTaskSidebar: () => void;
  setTaskSidebarVisible: (visible: boolean) => void;
  setSidebarNavConfig: (config: SidebarNavItem[]) => void;
  restoreSidebarNavConfig: (config: SidebarNavItem[]) => void;
  setMessageActionLayout: (layout: MessageActionLayout) => void;
  restoreMessageActionLayout: (layout: MessageActionLayout) => void;
  setReduceMotion: (reduce: boolean) => void;
  setOnline: (online: boolean) => void;
  setPendingOpsCount: (count: number) => void;
  setAccountSyncing: (accountId: string, syncing: boolean, progress?: AccountSyncProgress) => void;
  setAccountSyncError: (accountId: string, message: string | null) => void;
  setSyncingFolder: (folder: string | null) => void;
}

let messageActionLayoutWrite = Promise.resolve();

export const useUIStore = create<UIState>((set) => ({
  theme: "system",
  sidebarCollapsed: false,
  contactSidebarVisible: false,
  readingPanePosition: "right",
  readFilter: "all",
  emailListWidth: 320,
  emailDensity: "default",
  fontScale: isPhoneViewport() ? "large" : "default",
  colorTheme: "leaf",
  inboxViewMode: "unified",
  calendarView: "month",
  taskSidebarVisible: false,
  sidebarNavConfig: null,
  messageActionLayout: DEFAULT_MESSAGE_ACTION_LAYOUT,
  reduceMotion: false,
  isOnline: true,
  pendingOpsCount: 0,
  accountSyncProgress: {},
  accountSyncError: {},
  isSyncingFolder: null,
  mobileSidebarOpen: false,

  setTheme: (theme) => set({ theme }),
  toggleSidebar: () =>
    set((state) => {
      const collapsed = !state.sidebarCollapsed;
      setSetting("sidebar_collapsed", String(collapsed)).catch(() => {});
      return { sidebarCollapsed: collapsed };
    }),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),
  toggleMobileSidebar: () => set((state) => ({ mobileSidebarOpen: !state.mobileSidebarOpen })),
  toggleContactSidebar: () =>
    set((state) => {
      const visible = !state.contactSidebarVisible;
      setSetting("contact_sidebar_visible", String(visible)).catch(() => {});
      return { contactSidebarVisible: visible };
    }),
  setContactSidebarVisible: (contactSidebarVisible) => set({ contactSidebarVisible }),
  setReadingPanePosition: (readingPanePosition) => {
    setSetting("reading_pane_position", readingPanePosition).catch(() => {});
    set({ readingPanePosition });
  },
  setReadFilter: (readFilter) => {
    setSetting("read_filter", readFilter).catch(() => {});
    set({ readFilter });
  },
  setEmailListWidth: (emailListWidth) => {
    setSetting("email_list_width", String(emailListWidth)).catch(() => {});
    set({ emailListWidth });
  },
  setEmailDensity: (emailDensity) => {
    setSetting("email_density", emailDensity).catch(() => {});
    set({ emailDensity });
  },
  setFontScale: (fontScale) => {
    setSetting("font_size", fontScale).catch(() => {});
    set({ fontScale });
  },
  setColorTheme: (colorTheme) => {
    setSetting("color_theme", colorTheme).catch(() => {});
    set({ colorTheme });
  },
  setInboxViewMode: (inboxViewMode) => {
    setSetting("inbox_view_mode", inboxViewMode).catch(() => {});
    set({ inboxViewMode });
  },
  setCalendarView: (calendarView) => {
    setSetting("calendar_view", calendarView).catch(() => {});
    set({ calendarView });
  },
  toggleTaskSidebar: () =>
    set((state) => {
      const visible = !state.taskSidebarVisible;
      setSetting("task_sidebar_visible", String(visible)).catch(() => {});
      return { taskSidebarVisible: visible };
    }),
  setTaskSidebarVisible: (taskSidebarVisible) => set({ taskSidebarVisible }),
  setSidebarNavConfig: (sidebarNavConfig) => {
    setSetting("sidebar_nav_config", JSON.stringify(sidebarNavConfig)).catch(() => {});
    set({ sidebarNavConfig });
  },
  restoreSidebarNavConfig: (sidebarNavConfig) => set({ sidebarNavConfig }),
  setMessageActionLayout: (messageActionLayout) => {
    messageActionLayoutWrite = messageActionLayoutWrite
      .then(() => setSetting(MESSAGE_ACTION_LAYOUT_KEY, JSON.stringify(messageActionLayout)))
      .catch(() => {});
    set({ messageActionLayout });
  },
  restoreMessageActionLayout: (messageActionLayout) => set({ messageActionLayout }),
  setReduceMotion: (reduceMotion) => {
    setSetting("reduce_motion", String(reduceMotion)).catch(() => {});
    set({ reduceMotion });
  },
  setOnline: (isOnline) => set({ isOnline }),
  setPendingOpsCount: (pendingOpsCount) => set({ pendingOpsCount }),
  setAccountSyncing: (accountId, syncing, progress) => set((state) => {
    const accountSyncProgress = { ...state.accountSyncProgress };
    if (syncing) {
      accountSyncProgress[accountId] = progress ?? null;
    } else {
      delete accountSyncProgress[accountId];
    }
    return { accountSyncProgress };
  }),
  setAccountSyncError: (accountId, message) => set((state) => {
    const current = state.accountSyncError[accountId] ?? null;
    const next = message && message.length > 0 ? message : null;
    if (current === next) return state;
    const accountSyncError = { ...state.accountSyncError };
    if (next) accountSyncError[accountId] = next;
    else delete accountSyncError[accountId];
    return { accountSyncError };
  }),
  setSyncingFolder: (isSyncingFolder) => set({ isSyncingFolder }),
}));
