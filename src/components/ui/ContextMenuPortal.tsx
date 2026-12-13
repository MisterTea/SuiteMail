import { useState, useEffect } from "react";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { getActiveLabel } from "@/router/navigate";
import { useComposerStore } from "@/stores/composerStore";
import { useLabelStore } from "@/stores/labelStore";
import { archiveThread, trashThread, permanentDeleteThread, markThreadRead, starThread, spamThread, addThreadLabel, removeThreadLabel, removeThreadAndAdvance } from "@/services/emailActions";
import { pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { deleteDraftsForAccountThread } from "@/services/gmail/draftDeletion";
import { getMessagesForThread } from "@/services/db/messages";
import { snoozeThread, unsnoozeThread } from "@/services/snooze/snoozeManager";
import { getEnabledQuickStepsForAccount, type DbQuickStep } from "@/services/db/quickSteps";
import { executeQuickStep } from "@/services/quickSteps/executor";
import type { QuickStep, QuickStepAction } from "@/services/quickSteps/types";
import { SnoozeDialog } from "../email/SnoozeDialog";
import { useToastStore } from "@/stores/toastStore";
import { buildForwardQuote } from "@/utils/forwardQuoteBuilder";
import { loadForwardAttachments } from "@/services/attachments/loadForwardAttachments";
import { buildReplyAllRecipients } from "@/utils/emailUtils";
import { stripContractMarkup } from "@/services/contracts/contractMessage";
import { contractReplyFields } from "@/services/contracts/contractReply";
import {
  Reply,
  ReplyAll,
  Forward,
  Archive,
  Trash2,
  Mail,
  MailOpen,
  Star,
  Clock,
  Pin,
  Ban,
  Tag,
  FolderInput,
  ExternalLink,
  Pencil,
  Copy,
  Layers,
  VolumeX,
  Zap,
  Code,
  RefreshCw,
} from "lucide-react";
import { refreshMail } from "@/services/gmail/refreshMail";
import { useUIStore } from "@/stores/uiStore";
import { setThreadCategory, ALL_CATEGORIES } from "@/services/db/threadCategories";
import { escapeHtml, sanitizeHtml } from "@/utils/sanitize";

function buildQuote(msg: { from_name: string | null; from_address: string | null; date: string | number; body_html: string | null; body_text: string | null }): string {
  const normalizedDate = typeof msg.date === "number" && msg.date > 0 && msg.date < 1e12
    ? msg.date * 1000
    : msg.date;
  const date = escapeHtml(new Date(normalizedDate).toLocaleString());
  const safeName = msg.from_name ? escapeHtml(msg.from_name) : "";
  const safeAddress = escapeHtml(msg.from_address ?? "Unknown");
  const from = safeName ? `${safeName} &lt;${safeAddress}&gt;` : safeAddress;
  const body = msg.body_html
    ? sanitizeHtml(stripContractMarkup(msg.body_html))
    : escapeHtml(stripContractMarkup(msg.body_text ?? "")).replace(/\r?\n/g, "<br>");
  return `<br><br><div style="border-left:2px solid #ccc;padding-left:12px;margin-left:0;color:#666">On ${date}, ${from} wrote:<br>${body}</div>`;
}

export function ContextMenuPortal() {
  const menuType = useContextMenuStore((s) => s.menuType);
  const position = useContextMenuStore((s) => s.position);
  const data = useContextMenuStore((s) => s.data);
  const closeMenu = useContextMenuStore((s) => s.closeMenu);
  const [snoozeTarget, setSnoozeTarget] = useState<{ threadIds: string[]; accountId: string } | null>(null);

  const handleSnoozeAction = async (until: number) => {
    if (!snoozeTarget) return;
    const target = snoozeTarget;
    setSnoozeTarget(null);
    const threadMap = useThreadStore.getState().threadMap;
    const hadInboxById = new Map<string, boolean>();
    for (const id of target.threadIds) {
      const existing = threadMap.get(id);
      hadInboxById.set(id, existing ? existing.labelIds.includes("INBOX") : true);
      await snoozeThread(target.accountId, id, until);
      removeThreadAndAdvance(id, target.accountId);
    }
    const targetDate = new Date(until * 1000);
    const today = new Date();
    const isTomorrow =
      targetDate.getDate() === new Date(today.getTime() + 86400000).getDate() &&
      targetDate.getMonth() === new Date(today.getTime() + 86400000).getMonth();
    const timeStr = targetDate.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const dayStr = isTomorrow
      ? "Tomorrow"
      : targetDate.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    const targetLabel = `${dayStr}, ${timeStr}`;

    useToastStore.getState().showToast({
      message: `${target.threadIds.length > 1 ? `${target.threadIds.length} conversations` : "Conversation"} snoozed until ${targetLabel}`,
      icon: <Clock size={15} className="text-accent shrink-0" />,
      duration: 5000,
      action: {
        label: "Undo",
        onClick: async () => {
          try {
            useToastStore.getState().dismissToast();
            for (const id of target.threadIds) {
              await unsnoozeThread(target.accountId, id, { restoreInbox: hadInboxById.get(id) ?? true });
            }
          } catch (err) {
            console.error("Failed to undo snooze:", err);
          }
        },
      },
    });
  };

  if (!menuType) {
    if (snoozeTarget) {
      return (
        <SnoozeDialog
          onSnooze={handleSnoozeAction}
          onClose={() => setSnoozeTarget(null)}
        />
      );
    }
    return null;
  }

  const clampedPosition = {
    x: typeof window !== "undefined" ? Math.max(8, Math.min(position.x, window.innerWidth - 16)) : position.x,
    y: typeof window !== "undefined" ? Math.max(8, Math.min(position.y, window.innerHeight - 16)) : position.y,
  };

  return (
    <>
      {menuType === "sidebarLabel" && (
        <SidebarLabelMenu position={clampedPosition} data={data} onClose={closeMenu} />
      )}
      {menuType === "sidebarNav" && (
        <SidebarNavMenu position={clampedPosition} data={data} onClose={closeMenu} />
      )}
      {menuType === "thread" && (
        <ThreadMenu
          position={clampedPosition}
          data={data}
          onClose={closeMenu}
          onSnooze={setSnoozeTarget}
        />
      )}
      {menuType === "message" && (
        <MessageMenu position={clampedPosition} data={data} onClose={closeMenu} />
      )}
      {snoozeTarget && (
        <SnoozeDialog
          onSnooze={handleSnoozeAction}
          onClose={() => setSnoozeTarget(null)}
        />
      )}
    </>
  );
}

function SidebarLabelMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const onEdit = data["onEdit"] as (() => void) | undefined;
  const onDelete = data["onDelete"] as (() => void) | undefined;
  const activeAccountId = useAccountStore((s) => s.activeAccountId);

  const handleSync = () => {
    if (!activeAccountId) return;
    const labelId = data["labelId"] as string | undefined;
    useUIStore.getState().setSyncingFolder(labelId ?? "label");
    refreshMail([activeAccountId]);
  };

  const items: ContextMenuItem[] = [
    {
      id: "sync-folder",
      label: "Sync this folder",
      icon: RefreshCw,
      action: handleSync,
    },
    { id: "sep-sync", label: "", separator: true },
    {
      id: "edit-label",
      label: "Edit label",
      icon: Pencil,
      action: () => onEdit?.(),
    },
    {
      id: "delete-label",
      label: "Delete label",
      icon: Trash2,
      danger: true,
      action: () => onDelete?.(),
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function SidebarNavMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const navId = data["navId"] as string;

  const handleSync = () => {
    if (!activeAccountId) return;
    useUIStore.getState().setSyncingFolder(navId);
    refreshMail([activeAccountId]);
  };

  const items: ContextMenuItem[] = [
    {
      id: "sync-folder",
      label: "Sync this folder",
      icon: RefreshCw,
      action: handleSync,
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function ThreadMenu({
  position,
  data,
  onClose,
  onSnooze,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
  onSnooze: (target: { threadIds: string[]; accountId: string }) => void;
}) {
  const threadId = data["threadId"] as string;
  const threads = useThreadStore((s) => s.threads);
  const selectedThreadIds = useThreadStore((s) => s.selectedThreadIds);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  const activeLabel = getActiveLabel();
  const labels = useLabelStore((s) => s.labels);
  const openComposer = useComposerStore((s) => s.openComposer);
  const [quickSteps, setQuickSteps] = useState<DbQuickStep[]>([]);

  useEffect(() => {
    if (!activeAccountId) return;
    getEnabledQuickStepsForAccount(activeAccountId).then(setQuickSteps).catch(() => {
      // quick_steps table may not exist yet before migration
    });
  }, [activeAccountId]);

  // Determine target threads: if right-clicked thread is in multi-select, use all selected; otherwise just this one
  const isInMultiSelect = selectedThreadIds.has(threadId);
  const targetIds = isInMultiSelect && selectedThreadIds.size > 1
    ? [...selectedThreadIds]
    : [threadId];
  const isMulti = targetIds.length > 1;

  const thread = threads.find((t) => t.id === threadId);
  if (!thread || !activeAccountId) {
    return <ContextMenu items={[]} position={position} onClose={onClose} />;
  }

  const isTrashView = activeLabel === "trash";
  const canDelete = !isTrashView || accounts.find((a) => a.id === activeAccountId)?.provider !== "gmail_api";
  const isDraftsView = activeLabel === "drafts";
  const isSpamView = activeLabel === "spam";

  // For single thread: show current state. For multi: be generic
  const isRead = isMulti ? true : thread.isRead;
  const isStarred = isMulti ? false : thread.isStarred;
  const isPinned = isMulti ? false : thread.isPinned;
  const isMuted = isMulti ? false : thread.isMuted;

  const threadAccountId = thread.accountId || activeAccountId;

  const handleReply = async () => {
    const messages = await getMessagesForThread(threadAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    const contract = await contractReplyFields(lastMessage.body_html, lastMessage.body_text);
    openComposer({
      accountId: threadAccountId,
      mode: "reply",
      to: replyTo ? [replyTo] : [],
      subject: `Re: ${lastMessage.subject ?? ""}`,
      bodyHtml: "",
      quotedHtml: buildQuote(lastMessage),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.id,
      contractActive: contract.contractActive,
      contractText: contract.contractText,
    });
  };

  const handleReplyAll = async () => {
    const messages = await getMessagesForThread(threadAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    const accountEmail = accounts.find((a) => a.id === threadAccountId)?.email ?? null;
    const { to, cc } = buildReplyAllRecipients({
      replyTo: lastMessage.reply_to,
      fromAddress: lastMessage.from_address,
      toAddresses: lastMessage.to_addresses,
      ccAddresses: lastMessage.cc_addresses,
      selfEmail: accountEmail,
    });
    const contract = await contractReplyFields(lastMessage.body_html, lastMessage.body_text);
    openComposer({
      accountId: threadAccountId,
      mode: "replyAll",
      to,
      cc,
      subject: `Re: ${lastMessage.subject ?? ""}`,
      bodyHtml: "",
      quotedHtml: buildQuote(lastMessage),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.id,
      contractActive: contract.contractActive,
      contractText: contract.contractText,
    });
  };

  const handleForward = async () => {
    const messages = await getMessagesForThread(threadAccountId, thread.id);
    const lastMessage = messages[messages.length - 1];
    if (!lastMessage) return;
    let initialAttachments = [] as Awaited<ReturnType<typeof loadForwardAttachments>>;
    try {
      initialAttachments = await loadForwardAttachments(threadAccountId, lastMessage.id);
    } catch (err) {
      console.error("Failed to load attachments for forward:", err);
    }
    const rawSub = lastMessage.subject ?? "";
    openComposer({
      accountId: threadAccountId,
      mode: "forward",
      to: [],
      subject: rawSub.startsWith("Fwd:") ? rawSub : `Fwd: ${rawSub}`,
      quotedHtml: buildForwardQuote({ ...lastMessage, attachments: initialAttachments }),
      threadId: lastMessage.thread_id,
      inReplyToMessageId: lastMessage.id,
      attachments: initialAttachments,
    });
  };

  const handleArchive = async () => {
    for (const id of targetIds) {
      await archiveThread(activeAccountId, id, []);
    }
  };

  const handleDelete = async () => {
    if (!canDelete) return;
    for (const id of targetIds) {
      if (isTrashView) {
        await permanentDeleteThread(activeAccountId, id, []);
      } else if (isDraftsView) {
        useThreadStore.getState().removeThread(id);
        try {
          await deleteDraftsForAccountThread(activeAccountId, id);
        } catch (err) {
          console.error("Failed to delete drafts:", err);
        }
      } else {
        await trashThread(activeAccountId, id, []);
      }
    }
  };

  const handleToggleRead = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      const nextReadState = !t.isRead;
      await markThreadRead(activeAccountId, id, [], nextReadState);
      useToastStore.getState().showToast({
        message: nextReadState ? "Marked as read" : "Marked as unread",
        icon: nextReadState ? (
          <MailOpen size={15} className="text-accent shrink-0" />
        ) : (
          <Mail size={15} className="text-accent shrink-0" />
        ),
        duration: 4000,
        action: {
          label: nextReadState ? "Mark unread" : "Mark as read",
          onClick: async () => {
            try {
              await markThreadRead(activeAccountId, id, [], !nextReadState);
            } catch (err) {
              console.error("Failed to toggle read state:", err);
            }
          },
        },
      });
    }
  };

  const handleToggleStar = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      await starThread(activeAccountId, id, [], !t.isStarred);
    }
  };

  const handleTogglePin = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      const newPinned = !t.isPinned;
      useThreadStore.getState().updateThread(id, { isPinned: newPinned });
      if (newPinned) {
        await pinThreadDb(activeAccountId, id);
      } else {
        await unpinThreadDb(activeAccountId, id);
      }
    }
  };

  const handleSpam = async () => {
    for (const id of targetIds) {
      await spamThread(activeAccountId, id, [], !isSpamView);
    }
  };

  const handleSnooze = () => {
    onSnooze({ threadIds: [...targetIds], accountId: activeAccountId });
  };

  const handleToggleMute = async () => {
    for (const id of targetIds) {
      const t = threads.find((th) => th.id === id);
      if (!t) continue;
      const newMuted = !t.isMuted;
      if (newMuted) {
        const shouldArchive =
          t.labelIds.includes("INBOX") &&
          !t.labelIds.includes("SPAM") &&
          !t.labelIds.includes("TRASH");
        await muteThreadDb(activeAccountId, id);
        useThreadStore.getState().updateThread(id, { isMuted: true });
        if (shouldArchive) {
          await archiveThread(activeAccountId, id, []);
        }
      } else {
        await unmuteThreadDb(activeAccountId, id);
        useThreadStore.getState().updateThread(id, { isMuted: false });
      }
    }
  };

  const handlePopOut = async () => {
    try {
      if (typeof window !== "undefined" && window.supermail?.window?.openThreadWindow) {
        await window.supermail.window.openThreadWindow(thread.id, thread.accountId);
        return;
      }
      const windowLabel = `thread-${thread.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      const url = `index.html?thread=${encodeURIComponent(thread.id)}&account=${encodeURIComponent(thread.accountId)}`;
      window.open(url, windowLabel, "width=800,height=700");
    } catch (err) {
      console.error("Failed to open pop-out window:", err);
    }
  };

  const handleToggleLabel = async (labelId: string) => {
    for (const id of targetIds) {
      const t = useThreadStore.getState().threads.find((th) => th.id === id);
      if (!t) continue;
      const hasLabel = t.labelIds.includes(labelId);
      if (hasLabel) {
        await removeThreadLabel(activeAccountId, id, labelId);
        useThreadStore.getState().updateThread(id, {
          labelIds: t.labelIds.filter((l) => l !== labelId),
        });
      } else {
        await addThreadLabel(activeAccountId, id, labelId);
        useThreadStore.getState().updateThread(id, {
          labelIds: [...t.labelIds, labelId],
        });
      }
    }
  };

  // Build label submenu items
  const labelItems: ContextMenuItem[] = labels.map((label) => {
    // For single thread, show checkmark if label is applied
    const isApplied = !isMulti && thread.labelIds.includes(label.id);
    return {
      id: `label-${label.id}`,
      label: label.name,
      checked: isApplied,
      action: () => handleToggleLabel(label.id),
    };
  });

  const items: ContextMenuItem[] = [
    {
      id: "reply",
      label: "Reply",
      icon: Reply,
      shortcut: "r",
      disabled: isMulti,
      action: handleReply,
    },
    {
      id: "reply-all",
      label: "Reply All",
      icon: ReplyAll,
      shortcut: "a",
      disabled: isMulti,
      action: handleReplyAll,
    },
    {
      id: "forward",
      label: "Forward",
      icon: Forward,
      shortcut: "f",
      disabled: isMulti,
      action: handleForward,
    },
    { id: "sep-1", label: "", separator: true },
    {
      id: "archive",
      label: "Archive",
      icon: Archive,
      shortcut: "e",
      action: handleArchive,
    },
    ...(canDelete ? [{
      id: "delete",
      label: isTrashView ? "Delete Permanently" : "Delete",
      icon: Trash2,
      shortcut: "#",
      danger: isTrashView,
      action: handleDelete,
    }] : []),
    {
      id: "toggle-read",
      label: isRead ? "Mark as Unread" : "Mark as Read",
      icon: isRead ? Mail : MailOpen,
      action: handleToggleRead,
    },
    {
      id: "toggle-star",
      label: isStarred ? "Unstar" : "Star",
      icon: Star,
      shortcut: "s",
      action: handleToggleStar,
    },
    { id: "sep-2", label: "", separator: true },
    ...(activeLabel !== "trash" && activeLabel !== "spam"
      ? [{
          id: "snooze",
          label: "Snooze...",
          icon: Clock,
          shortcut: "h",
          action: handleSnooze,
        }]
      : []),
    {
      id: "toggle-pin",
      label: isPinned ? "Unpin" : "Pin",
      icon: Pin,
      shortcut: "p",
      action: handleTogglePin,
    },
    {
      id: "toggle-mute",
      label: isMuted ? "Unmute" : "Mute",
      icon: VolumeX,
      shortcut: "m",
      action: handleToggleMute,
    },
    {
      id: "spam",
      label: isSpamView ? "Not Spam" : "Report Spam",
      icon: Ban,
      shortcut: "!",
      action: handleSpam,
    },
    { id: "sep-3", label: "", separator: true },
    ...(labelItems.length > 0
      ? [{
          id: "apply-label",
          label: "Apply Label",
          icon: Tag,
          children: labelItems,
        }]
      : []),
    {
      id: "move-to-folder",
      label: "Move to Folder",
      icon: FolderInput,
      shortcut: "v",
      action: () => {
        window.dispatchEvent(new CustomEvent("suitemail-move-to-folder", { detail: { threadIds: [...targetIds], accountId: thread.accountId || activeAccountId } }));
      },
    },
    {
      id: "move-to-category",
      label: "Move to Category",
      icon: Layers,
      children: ALL_CATEGORIES.map((cat) => ({
        id: `cat-${cat}`,
        label: cat,
        action: async () => {
          for (const id of targetIds) {
            await setThreadCategory(activeAccountId, id, cat, true);
          }
          window.dispatchEvent(new Event("suitemail-sync-done"));
        },
      })),
    },
    ...(quickSteps.length > 0
      ? [
          { id: "sep-4", label: "", separator: true },
          {
            id: "quick-steps",
            label: "Quick Steps",
            icon: Zap,
            children: quickSteps.map((qs) => {
              let parsedActions: QuickStepAction[] = [];
              try {
                parsedActions = JSON.parse(qs.actions_json) as QuickStepAction[];
              } catch { /* ignore */ }
              return {
                id: `qs-${qs.id}`,
                label: qs.name,
                action: async () => {
                  const step: QuickStep = {
                    id: qs.id,
                    accountId: qs.account_id,
                    name: qs.name,
                    description: qs.description,
                    shortcut: qs.shortcut,
                    actions: parsedActions,
                    icon: qs.icon,
                    isEnabled: qs.is_enabled === 1,
                    continueOnError: qs.continue_on_error === 1,
                    sortOrder: qs.sort_order,
                    createdAt: qs.created_at,
                  };
                  await executeQuickStep(step, [...targetIds], activeAccountId);
                },
              };
            }),
          } as ContextMenuItem,
        ]
      : []),
    {
      id: "pop-out",
      label: "Open in New Window",
      icon: ExternalLink,
      disabled: isMulti,
      action: handlePopOut,
    },
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}

function MessageMenu({
  position,
  data,
  onClose,
}: {
  position: { x: number; y: number };
  data: Record<string, unknown>;
  onClose: () => void;
}) {
  const openComposer = useComposerStore((s) => s.openComposer);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccountId = useAccountStore((s) => s.activeAccountId);

  const messageId = data["messageId"] as string;
  const threadId = data["threadId"] as string;
  const accountId = data["accountId"] as string | null;
  const fromAddress = data["fromAddress"] as string | null;
  const fromName = data["fromName"] as string | null;
  const replyTo = data["replyTo"] as string | null;
  const toAddresses = data["toAddresses"] as string | null;
  const ccAddresses = data["ccAddresses"] as string | null;
  const subject = data["subject"] as string | null;
  const date = data["date"] as string | number;
  const bodyHtml = data["bodyHtml"] as string | null;
  const bodyText = data["bodyText"] as string | null;

  const msg = { from_name: fromName, from_address: fromAddress, date, body_html: bodyHtml, body_text: bodyText, subject, to_addresses: toAddresses };

  const handleReply = async () => {
    const replyAddr = replyTo ?? fromAddress;
    const contract = await contractReplyFields(bodyHtml, bodyText);
    openComposer({
      accountId: accountId ?? activeAccountId,
      mode: "reply",
      to: replyAddr ? [replyAddr] : [],
      subject: `Re: ${subject ?? ""}`,
      bodyHtml: "",
      quotedHtml: buildQuote(msg),
      threadId,
      inReplyToMessageId: messageId,
      contractActive: contract.contractActive,
      contractText: contract.contractText,
    });
  };

  const handleReplyAll = async () => {
    const accountEmail = accounts.find((a) => a.id === (accountId ?? activeAccountId))?.email ?? null;
    const { to, cc } = buildReplyAllRecipients({
      replyTo,
      fromAddress,
      toAddresses,
      ccAddresses,
      selfEmail: accountEmail,
    });
    const contract = await contractReplyFields(bodyHtml, bodyText);
    openComposer({
      accountId: accountId ?? activeAccountId,
      mode: "replyAll",
      to,
      cc,
      subject: `Re: ${subject ?? ""}`,
      bodyHtml: "",
      quotedHtml: buildQuote(msg),
      threadId,
      inReplyToMessageId: messageId,
      contractActive: contract.contractActive,
      contractText: contract.contractText,
    });
  };

  const handleForward = async () => {
    const targetAccountId = accountId ?? activeAccountId;
    let initialAttachments = [] as Awaited<ReturnType<typeof loadForwardAttachments>>;
    if (targetAccountId && messageId) {
      try {
        initialAttachments = await loadForwardAttachments(targetAccountId, messageId);
      } catch (err) {
        console.error("Failed to load attachments for forward:", err);
      }
    }
    const rawSub = subject ?? "";
    openComposer({
      accountId: targetAccountId,
      mode: "forward",
      to: [],
      subject: rawSub.startsWith("Fwd:") ? rawSub : `Fwd: ${rawSub}`,
      quotedHtml: buildForwardQuote({ ...msg, attachments: initialAttachments }),
      threadId,
      inReplyToMessageId: messageId,
      attachments: initialAttachments,
    });
  };

  const handleCopy = async () => {
    const text = bodyText ?? "";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback: no-op in non-secure contexts
    }
  };

  const items: ContextMenuItem[] = [
    {
      id: "reply",
      label: "Reply",
      icon: Reply,
      shortcut: "r",
      action: handleReply,
    },
    {
      id: "reply-all",
      label: "Reply All",
      icon: ReplyAll,
      shortcut: "a",
      action: handleReplyAll,
    },
    {
      id: "forward",
      label: "Forward",
      icon: Forward,
      shortcut: "f",
      action: handleForward,
    },
    { id: "sep-1", label: "", separator: true },
    {
      id: "copy-text",
      label: "Copy Message Text",
      icon: Copy,
      action: handleCopy,
    },
    ...(accountId
      ? [
          { id: "sep-2", label: "", separator: true },
          {
            id: "view-source",
            label: "View Source",
            icon: Code,
            action: () => {
              window.dispatchEvent(
                new CustomEvent("suitemail-view-raw-message", {
                  detail: { messageId, accountId },
                }),
              );
            },
          },
        ]
      : []),
  ];

  return <ContextMenu items={items} position={position} onClose={onClose} />;
}
