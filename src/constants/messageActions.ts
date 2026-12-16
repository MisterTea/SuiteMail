import {
  Archive, Ban, BellRing, Clock, Code2, Filter, FolderInput, Forward, Info, Languages,
  Mail, MailMinus, Pin, Reply, ReplyAll, Star, Trash2, VolumeX,
} from "lucide-react";

export const MESSAGE_ACTIONS = {
  archive: { label: "Archive", icon: Archive },
  replyAll: { label: "Reply all", icon: ReplyAll },
  forward: { label: "Forward", icon: Forward },
  star: { label: "Star", icon: Star },
  reply: { label: "Reply", icon: Reply },
  translate: { label: "Translate", icon: Languages },
  filterLikeThis: { label: "Filter emails like this", icon: Filter },
  metadata: { label: "View metadata", icon: Info },
  htmlSource: { label: "View HTML source", icon: Code2 },
  markRead: { label: "Mark read or unread", icon: Mail },
  pin: { label: "Pin or unpin", icon: Pin },
  snooze: { label: "Snooze", icon: Clock },
  move: { label: "Move to folder", icon: FolderInput },
  spam: { label: "Report spam", icon: Ban },
  unsubscribe: { label: "Unsubscribe & archive", icon: MailMinus },
  mute: { label: "Mute conversation", icon: VolumeX },
  followUp: { label: "Follow-up reminder", icon: BellRing },
  trash: { label: "Trash", icon: Trash2 },
};

export type MessageActionId = keyof typeof MESSAGE_ACTIONS;
export type MessageActionLayout = {
  topBar: MessageActionId[];
  more: MessageActionId[];
};

export const MESSAGE_ACTION_LAYOUT_KEY = "message_action_layout";
export const TOP_BAR_LIMIT = 5;
const actionIds = Object.keys(MESSAGE_ACTIONS) as MessageActionId[];
export const DEFAULT_MESSAGE_ACTION_LAYOUT: MessageActionLayout = {
  topBar: actionIds.slice(0, TOP_BAR_LIMIT),
  more: actionIds.slice(TOP_BAR_LIMIT),
};

export function parseMessageActionLayout(saved: string | null): MessageActionLayout {
  if (!saved) return DEFAULT_MESSAGE_ACTION_LAYOUT;
  try {
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed?.topBar) || !Array.isArray(parsed.more)) {
      return DEFAULT_MESSAGE_ACTION_LAYOUT;
    }
    const seen = new Set<MessageActionId>();
    const valid = (ids: unknown[]) => ids.filter((id): id is MessageActionId => {
      const action = id as MessageActionId;
      if (!actionIds.includes(action) || seen.has(action)) return false;
      seen.add(action);
      return true;
    });
    const topBar = valid(parsed.topBar);
    const more = valid(parsed.more);
    return {
      topBar: topBar.slice(0, TOP_BAR_LIMIT),
      more: [...topBar.slice(TOP_BAR_LIMIT), ...more, ...actionIds.filter((id) => !seen.has(id))],
    };
  } catch {
    return DEFAULT_MESSAGE_ACTION_LAYOUT;
  }
}
