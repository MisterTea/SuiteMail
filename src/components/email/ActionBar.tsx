import { useState, useEffect, useCallback } from "react";
import type { Thread } from "@/stores/threadStore";
import { useThreadStore } from "@/stores/threadStore";
import { useAccountStore } from "@/stores/accountStore";
import { buildReplyAllRecipients } from "@/utils/emailUtils";
import { useActiveLabel } from "@/hooks/useRouteNavigation";
import { navigateToLabel } from "@/router/navigate";
import { useUIStore } from "@/stores/uiStore";
import { MESSAGE_ACTIONS, type MessageActionId } from "@/constants/messageActions";
import { archiveThread, trashThread, permanentDeleteThread, markThreadRead, starThread, spamThread, removeThreadAndAdvance } from "@/services/emailActions";
import { pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { deleteDraftsForAccountThread } from "@/services/gmail/draftDeletion";
import { snoozeThread, unsnoozeThread } from "@/services/snooze/snoozeManager";
import { SnoozeDialog } from "./SnoozeDialog";
import { FollowUpDialog } from "./FollowUpDialog";
import { MessageMetadataPopover } from "./MessageMetadataPopover";
import { HtmlSourceModal } from "./HtmlSourceModal";
import { Archive, Trash2, MailOpen, Mail, Star, Clock, Ban, Pin, MailMinus, BellRing, VolumeX, Reply, ReplyAll, Forward, FolderInput, Printer, Download, ExternalLink, PanelRightClose, PanelRightOpen, ListTodo, ArrowLeft, Menu, MoreHorizontal } from "lucide-react";
import type { DbMessage } from "@/services/db/messages";
import { insertFollowUpReminder, getFollowUpForThread, cancelFollowUpForThread } from "@/services/db/followUpReminders";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { AiFilterSuggestModal } from "@/components/settings/AiFilterSuggestModal";
import { Modal } from "@/components/ui/Modal";
import { useNativePhone } from "@/hooks/useNativePhone";
import { useToastStore } from "@/stores/toastStore";
import { insertFilter } from "@/services/db/filters";

interface ActionBarProps {
  thread: Thread;
  messages?: DbMessage[];
  noReply?: boolean;
  defaultReplyMode?: "reply" | "replyAll";
  contactSidebarVisible?: boolean;
  taskSidebarVisible?: boolean;
  onReply?: () => void;
  onReplyAll?: () => void;
  onForward?: () => void;
  filterMessage?: DbMessage;
  onTranslate?: () => void;
  translationLabel?: string;
  translating?: boolean;
  onPrint?: () => void;
  onExport?: () => void;
  onPopOut?: () => void;
  onToggleContactSidebar?: () => void;
  onToggleTaskSidebar?: () => void;
}

interface MessageAction {
  title: string;
  label?: string;
  run?: () => void | Promise<void>;
  available?: boolean;
  disabled?: boolean;
  pressed?: boolean;
}

function Separator() {
  return <div className="w-px h-4 bg-border-primary/50 mx-1.5 shrink-0" />;
}

export function ActionBar({ thread, messages, noReply, defaultReplyMode = "reply", contactSidebarVisible, taskSidebarVisible, onReply, onReplyAll, onForward, filterMessage, onTranslate, translationLabel = "Translate", translating, onPrint, onExport, onPopOut, onToggleContactSidebar, onToggleTaskSidebar }: ActionBarProps) {
  const androidMobile = useNativePhone();
  const messageActionLayout = useUIStore((s) => s.messageActionLayout);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [filterExample, setFilterExample] = useState<DbMessage>();
  const [metadataThreadId, setMetadataThreadId] = useState<string | null>(null);
  const [htmlSourceThreadId, setHtmlSourceThreadId] = useState<string | null>(null);
  const updateThread = useThreadStore((s) => s.updateThread);
  const removeThread = useThreadStore((s) => s.removeThread);
  const activeAccountId = thread.accountId;
  const activeAccountEmail = useAccountStore(
    (s) => s.accounts.find((a) => a.id === activeAccountId)?.email ?? null,
  );
  const closeFilter = useCallback(() => setFilterExample(undefined), []);
  useEffect(closeFilter, [closeFilter, activeAccountId, thread.id]);
  const activeLabel = useActiveLabel();
  const isGmail = useAccountStore((s) => s.accounts.find((a) => a.id === activeAccountId)?.provider === "gmail_api");
  const canDelete = activeLabel !== "trash" || !isGmail;
  const [showSnooze, setShowSnooze] = useState(false);
  const [showFollowUp, setShowFollowUp] = useState(false);
  const [hasFollowUp, setHasFollowUp] = useState(false);
  const isSpamView = activeLabel === "spam";
  const hasLastMessage = !!messages?.length;

  const lastMsg = messages?.[messages.length - 1];
  const replyAllRecipients = (() => {
    if (!lastMsg) return { count: 0, hasMultiple: false };
    const { to, cc } = buildReplyAllRecipients({
      replyTo: lastMsg.reply_to,
      fromAddress: lastMsg.from_address,
      toAddresses: lastMsg.to_addresses,
      ccAddresses: lastMsg.cc_addresses,
      selfEmail: activeAccountEmail,
    });
    const count = to.length + cc.length;
    return { count, hasMultiple: count > 1 };
  })();

  // Check if thread has an active follow-up reminder
  useEffect(() => {
    if (!activeAccountId) return;
    getFollowUpForThread(activeAccountId, thread.id)
      .then((r) => setHasFollowUp(r !== null))
      .catch(() => setHasFollowUp(false));
  }, [activeAccountId, thread.id]);

  const handleToggleRead = async () => {
    if (!activeAccountId) return;
    const nextReadState = !thread.isRead;
    await markThreadRead(activeAccountId, thread.id, [], nextReadState);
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
            await markThreadRead(activeAccountId, thread.id, [], !nextReadState);
          } catch (err) {
            console.error("Failed to toggle read state:", err);
          }
        },
      },
    });
  };

  const handleToggleStar = async () => {
    if (!activeAccountId) return;
    const nextStarred = !thread.isStarred;
    await starThread(activeAccountId, thread.id, [], nextStarred);
    useToastStore.getState().showToast({
      message: nextStarred ? "Marked as Starred" : "Removed from Starred",
      icon: <Star size={14} className={nextStarred ? "fill-amber-400 text-amber-500 shrink-0" : "text-text-tertiary shrink-0"} />,
      duration: 3000,
      action: {
        label: "Undo",
        onClick: async () => {
          try {
            await starThread(activeAccountId, thread.id, [], !nextStarred);
          } catch (err) {
            console.error("Failed to undo star:", err);
          }
        },
      },
    });
  };

  const handleArchive = async () => {
    if (!activeAccountId) return;
    await archiveThread(activeAccountId, thread.id, []);
  };

  const handleDelete = async () => {
    if (!activeAccountId || !canDelete) return;
    const isTrashView = activeLabel === "trash";
    const isDraftsView = activeLabel === "drafts";
    if (isTrashView) {
      await permanentDeleteThread(activeAccountId, thread.id, []);
    } else if (isDraftsView) {
      removeThread(thread.id);
      try {
        await deleteDraftsForAccountThread(activeAccountId, thread.id);
      } catch (err) {
        console.error("Failed to delete drafts:", err);
      }
    } else {
      await trashThread(activeAccountId, thread.id, []);
    }
  };

  const handleSnooze = async (until: number) => {
    if (!activeAccountId) return;
    setShowSnooze(false);

    // Compute target time label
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

    const hadInbox = thread.labelIds.includes("INBOX");

    // Immediate optimistic removal from view
    removeThreadAndAdvance(thread.id, activeAccountId);

    const snoozePromise = snoozeThread(activeAccountId, thread.id, until).catch((err) => {
      console.error("Failed to snooze:", err);
    });

    // Immediate action feedback toast with one-tap Undo
    useToastStore.getState().showToast({
      message: `Snoozed until ${targetLabel}`,
      icon: <Clock size={15} className="text-accent shrink-0" />,
      duration: 5000,
      action: {
        label: "Undo",
        onClick: async () => {
          try {
            useToastStore.getState().dismissToast();
            await snoozePromise;
            await unsnoozeThread(activeAccountId, thread.id, { restoreInbox: hadInbox });
          } catch (err) {
            console.error("Failed to undo snooze:", err);
          }
        },
      },
    });

    await snoozePromise;
  };

  const handleSpam = async () => {
    if (!activeAccountId) return;
    await spamThread(activeAccountId, thread.id, [], !isSpamView);
  };

  // Find the first message with an unsubscribe header
  const unsubscribeMessage = messages?.find((m) => m.list_unsubscribe);
  const hasUnsubscribe = !!unsubscribeMessage?.list_unsubscribe;
  const [unsubscribeStatus, setUnsubscribeStatus] = useState<"idle" | "loading" | "done">("idle");

  const handleUnsubscribe = async () => {
    if (!unsubscribeMessage?.list_unsubscribe || !activeAccountId) return;
    setUnsubscribeStatus("loading");
    if (androidMobile) useToastStore.getState().showToast({message:"Requesting unsubscribe…",duration:0});
    try {
      const { executeUnsubscribe } = await import("@/services/unsubscribe/unsubscribeManager");
      const result = await executeUnsubscribe(
        activeAccountId,
        thread.id,
        unsubscribeMessage.from_address ?? "unknown",
        unsubscribeMessage.from_name,
        unsubscribeMessage.list_unsubscribe,
        unsubscribeMessage.list_unsubscribe_post,
      );
      if (androidMobile && result.success && result.method === "browser") {
        setUnsubscribeStatus("idle");
        useToastStore.getState().showToast({message:"Finish unsubscribing in your browser. Your message has not been archived.",duration:8000});
        return;
      }
      if (result.success) {
        setUnsubscribeStatus("done");
        try {
          if (unsubscribeMessage.from_address && !androidMobile) {
            await insertFilter({
              accountId: activeAccountId,
              name: `Auto-archive: ${unsubscribeMessage.from_name || unsubscribeMessage.from_address}`,
              criteria: { from: unsubscribeMessage.from_address },
              actions: { archive: true },
              isEnabled: true,
            });
          }
        } catch {
          // ignore filter insert failure
        }
        // Auto-archive after successful unsubscribe only if the thread is in Inbox (never strip SPAM/TRASH)
        const shouldArchive =
          thread.labelIds.includes("INBOX") &&
          !thread.labelIds.includes("SPAM") &&
          !thread.labelIds.includes("TRASH");
        if (shouldArchive) {
          await archiveThread(activeAccountId, thread.id, []);
        }
        if (androidMobile) {
          useToastStore.getState().showToast({
            message: shouldArchive
              ? "Unsubscribe request accepted. Conversation archived."
              : "Unsubscribe request accepted.",
            duration: 8000,
          });
        }
      } else {
        if (androidMobile) useToastStore.getState().showToast({message:"Couldn’t unsubscribe. Try again from the message actions.",duration:8000});
        setUnsubscribeStatus("idle");
      }
    } catch (err) {
      console.error("Failed to unsubscribe:", err);
      if (androidMobile) useToastStore.getState().showToast({message:"Couldn’t unsubscribe. Try again from the message actions.",duration:8000});
      setUnsubscribeStatus("idle");
    }
  };

  const handleTogglePin = async () => {
    if (!activeAccountId) return;
    const newPinned = !thread.isPinned;
    updateThread(thread.id, { isPinned: newPinned });
    try {
      if (newPinned) {
        await pinThreadDb(activeAccountId, thread.id);
        useToastStore.getState().showToast({
          message: "Thread pinned to top",
          icon: <Pin size={14} className="text-accent fill-current -rotate-45" />,
        });
      } else {
        await unpinThreadDb(activeAccountId, thread.id);
        useToastStore.getState().showToast({
          message: "Thread unpinned",
          icon: <Pin size={14} className="text-text-tertiary" />,
        });
      }
    } catch (err) {
      console.error("Failed to toggle pin:", err);
      updateThread(thread.id, { isPinned: !newPinned });
    }
  };

  const handleToggleMute = async () => {
    if (!activeAccountId) return;
    const newMuted = !thread.isMuted;
    if (newMuted) {
      // Mute: mark as muted and archive only if the thread is in Inbox (never strip SPAM/TRASH)
      const shouldArchive =
        thread.labelIds.includes("INBOX") &&
        !thread.labelIds.includes("SPAM") &&
        !thread.labelIds.includes("TRASH");
      updateThread(thread.id, { isMuted: true });
      try {
        await muteThreadDb(activeAccountId, thread.id);
        if (shouldArchive) {
          await archiveThread(activeAccountId, thread.id, []);
        }
      } catch (err) {
        console.error("Failed to mute:", err);
        await unmuteThreadDb(activeAccountId, thread.id);
        updateThread(thread.id, { isMuted: false });
      }
    } else {
      // Unmute
      updateThread(thread.id, { isMuted: false });
      try {
        await unmuteThreadDb(activeAccountId, thread.id);
      } catch (err) {
        console.error("Failed to unmute:", err);
        updateThread(thread.id, { isMuted: true });
      }
    }
  };

  const handleFollowUp = async (remindAt: number) => {
    if (!activeAccountId || !messages || messages.length === 0) return;
    setShowFollowUp(false);
    const lastMsg = messages[messages.length - 1]!;
    try {
      await insertFollowUpReminder(activeAccountId, thread.id, lastMsg.id, remindAt);
      setHasFollowUp(true);
    } catch (err) {
      console.error("Failed to set follow-up reminder:", err);
    }
  };

  const handleCancelFollowUp = async () => {
    if (!activeAccountId) return;
    try {
      await cancelFollowUpForThread(activeAccountId, thread.id);
      setHasFollowUp(false);
    } catch (err) {
      console.error("Failed to cancel follow-up:", err);
    }
  };

  const actions: Record<MessageActionId, MessageAction> = {
    archive: { title: "Archive (e)", run: handleArchive },
    replyAll: { title: "Reply All (a)", run: onReplyAll, available: hasLastMessage, disabled: noReply },
    forward: { title: "Forward (f)", run: onForward, available: hasLastMessage },
    star: {
      title: thread.isStarred ? "Unstar (s)" : "Star (s)",
      label: thread.isStarred ? "Starred" : "Star",
      run: handleToggleStar,
      pressed: thread.isStarred,
    },
    reply: { title: "Reply (r)", run: onReply, available: hasLastMessage, disabled: noReply },
    translate: { title: translationLabel, label: translationLabel, run: onTranslate, disabled: translating },
    filterLikeThis: {
      title: "Filter emails like this",
      run: filterMessage ? () => setFilterExample(filterMessage) : undefined,
    },
    metadata: {
      title: "View metadata",
      run: () => setMetadataThreadId(thread.id),
      available: !!activeAccountId && hasLastMessage,
    },
    htmlSource: {
      title: "View HTML source",
      run: () => setHtmlSourceThreadId(thread.id),
      available: hasLastMessage,
    },
    markRead: {
      title: thread.isRead ? "Mark unread" : "Mark read",
      label: thread.isRead ? "Mark unread" : "Mark read",
      run: handleToggleRead,
    },
    pin: {
      title: thread.isPinned ? "Unpin (p)" : "Pin (p)",
      label: thread.isPinned ? "Unpin from top" : "Pin to top",
      run: handleTogglePin,
    },
    snooze: {
      title: "Snooze (h)",
      run: () => setShowSnooze(true),
      available: activeLabel !== "trash" && activeLabel !== "spam" && !thread.labelIds.includes("TRASH") && !thread.labelIds.includes("SPAM"),
    },
    move: {
      title: "Move to folder (v)",
      run: () => { window.dispatchEvent(new CustomEvent("suitemail-move-to-folder", { detail: { threadIds: [thread.id], accountId: thread.accountId } })); },
    },
    spam: {
      title: isSpamView ? "Not Spam (!)" : "Report Spam (!)",
      label: isSpamView ? "Not spam" : "Report spam",
      run: handleSpam,
    },
    unsubscribe: {
      title: "Unsubscribe (u)",
      label: unsubscribeStatus === "loading" ? "Unsubscribing…" : unsubscribeStatus === "done" ? "Unsubscribe requested" : undefined,
      run: handleUnsubscribe,
      available: hasUnsubscribe,
      disabled: unsubscribeStatus !== "idle",
    },
    mute: { title: "Mute conversation", label: thread.isMuted ? "Unmute" : undefined, run: handleToggleMute },
    followUp: {
      title: "Follow-up reminder",
      label: hasFollowUp ? "Cancel reminder" : "Remind me if no reply",
      run: hasFollowUp ? handleCancelFollowUp : () => setShowFollowUp(true),
    },
    trash: {
      title: activeLabel === "trash" ? "Delete permanently (#)" : "Delete (#)",
      label: activeLabel === "trash" ? "Delete forever" : undefined,
      run: () => activeLabel === "trash" ? setConfirmDelete(true) : handleDelete(),
      available: canDelete,
    },
  };

  const isAvailable = (id: MessageActionId) => actions[id].available !== false && !!actions[id].run;
  const topActions = androidMobile ? messageActionLayout.topBar.filter(isAvailable) : [];
  const moreActions = (androidMobile ? messageActionLayout.more : ["translate", "filterLikeThis", "metadata", "htmlSource"] as const).filter(isAvailable);
  const phoneActionClass = "flex min-h-12 min-w-0! flex-col items-center justify-center gap-0.5 rounded-xl text-xs font-medium text-text-secondary active:bg-accent/10 disabled:opacity-50";

  return (
    <>
      {androidMobile && (
        <div
          data-testid="android-message-actions"
          className="grid shrink-0 border-b border-border-primary bg-bg-primary px-1 py-0.5"
          style={{ gridTemplateColumns: `repeat(${topActions.length + 2}, minmax(0, 1fr))` }}
        >
          <button type="button" title="Back to list" aria-label="Back to list"
            onClick={() => navigateToLabel(activeLabel)} className={phoneActionClass}>
            <ArrowLeft size={19} aria-hidden="true" />
            <span>Back</span>
          </button>
          {topActions.map((id) => {
            const { icon: Icon, label: defaultLabel } = MESSAGE_ACTIONS[id];
            const { label = defaultLabel, title, run, disabled, pressed } = actions[id];
            return (
              <button key={id} type="button" title={title} aria-label={label} aria-pressed={pressed}
                disabled={disabled} onClick={run} className={phoneActionClass}>
                <Icon size={19} className={pressed ? "fill-amber-400 text-amber-500" : ""} aria-hidden="true" />
                <span className="max-w-full truncate px-0.5">{label}</span>
              </button>
            );
          })}
          <button type="button" title="More message actions" aria-label="More message actions"
            aria-expanded={showMore} aria-haspopup="dialog" onClick={() => setShowMore(true)} className={phoneActionClass}>
              <MoreHorizontal size={19} aria-hidden="true" />
              <span>More</span>
          </button>
        </div>
      )}
      {showMore && <Modal isOpen onClose={() => setShowMore(false)} title="Message actions" width="w-full max-w-md"
        headerClassName="px-4 py-0" panelClassName="pb-1!">
        <div data-compact-menu={androidMobile || undefined} className={androidMobile
          ? "max-h-[calc(var(--mobile-viewport-height,100dvh)-var(--safe-area-inset-top,env(safe-area-inset-top,0px))-var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))-6rem)] overflow-y-auto overscroll-contain px-2 py-1"
          : "space-y-1 px-3 pb-4"}>
          {!androidMobile && <p className="truncate px-3 py-2 text-sm text-text-tertiary">{thread.subject}</p>}
          {moreActions.map((id) => {
            const { icon: Icon, label: defaultLabel } = MESSAGE_ACTIONS[id];
            const { label = defaultLabel, title, run, disabled, pressed } = actions[id];
            return (
              <button key={id} type="button" title={title} disabled={disabled} aria-pressed={pressed}
                onClick={() => { setShowMore(false); void run?.(); }}
                className={`flex w-full items-center rounded-xl text-left text-text-primary active:bg-accent/10 disabled:opacity-50 ${androidMobile ? `gap-3 px-3 py-1 text-sm ${id === "markRead" ? "min-h-12!" : ""}` : "gap-3 px-3 py-2 text-sm"}`}>
                <Icon size={androidMobile ? 18 : 22} className={pressed ? "shrink-0 fill-amber-400 text-amber-500" : "shrink-0 text-text-secondary"} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      </Modal>}
      {filterExample?.thread_id === thread.id && filterExample.account_id === activeAccountId && (
        <AiFilterSuggestModal
          isOpen
          accountId={filterExample.account_id}
          exampleMessage={filterExample}
          onClose={closeFilter}
          onFilterAdded={() => useToastStore.getState().showToast({ message: "Filter created" })}
        />
      )}
      {metadataThreadId === thread.id && activeAccountId && messages && (
        <MessageMetadataPopover
          accountId={activeAccountId}
          threadId={thread.id}
          messages={messages}
          onClose={() => setMetadataThreadId(null)}
        />
      )}
      {htmlSourceThreadId === thread.id && messages && (
        <HtmlSourceModal
          messages={messages}
          onClose={() => setHtmlSourceThreadId(null)}
        />
      )}
      {!androidMobile && (<>
      <div className="flex items-center flex-nowrap gap-1 px-2 md:px-3.5 py-1.5 border-b border-border-primary/80 bg-bg-secondary/70 backdrop-blur-md overflow-x-auto scrollbar-none touch-pan-x shrink-0">
        {/* Mobile Back & Menu buttons */}
        <div className="flex items-center shrink-0 md:hidden gap-1 mr-1 sticky left-0 z-10 bg-bg-secondary/95 py-0.5 pl-0.5 pr-1 rounded-r-lg">
          <Button
            variant="secondary"
            iconOnly
            icon={<ArrowLeft size={18} />}
            onClick={() => navigateToLabel(activeLabel)}
            title="Back to list"
            aria-label="Back to list"
            className="w-12 h-12 min-w-[48px] min-h-[48px] text-text-primary hover:bg-bg-hover active:bg-accent/15 active:scale-90 transition-all rounded-full touch-manipulation"
          />
          <Button
            variant="secondary"
            iconOnly
            icon={<Menu size={18} />}
            onClick={() => useUIStore.getState().toggleMobileSidebar()}
            title="Open menu"
            aria-label="Open menu"
            data-testid="mobile-menu-button"
            className="w-12 h-12 min-w-[48px] min-h-[48px] text-text-secondary hover:bg-bg-hover active:scale-90 transition-all rounded-full touch-manipulation"
          />
        </div>
        {(onTranslate || hasLastMessage) && (
          <Button
            variant="secondary"
            iconOnly
            icon={<MoreHorizontal size={18} />}
            onClick={() => setShowMore(true)}
            title="More message actions"
            aria-label="More message actions"
            aria-haspopup="dialog"
            className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 touch-manipulation shrink-0"
          />
        )}
        {/* Reply / Forward group */}
        {hasLastMessage && (
          <>
            <Button
              variant="secondary"
              iconOnly
              icon={
                defaultReplyMode === "replyAll" ? (
                  <div className="relative flex items-center justify-center">
                    <ReplyAll size={16} />
                    {replyAllRecipients.hasMultiple && (
                      <span
                        className="absolute -top-1.5 -right-2 min-w-[15px] h-3.5 px-0.5 rounded-full bg-accent text-white text-[9px] font-bold flex items-center justify-center leading-none ring-1 ring-bg-secondary"
                        aria-label={`${replyAllRecipients.count} recipients`}
                      >
                        {replyAllRecipients.count}
                      </span>
                    )}
                  </div>
                ) : (
                  <Reply size={16} />
                )
              }
              onClick={defaultReplyMode === "replyAll" ? onReplyAll : onReply}
              disabled={noReply}
              title={noReply ? "This sender does not accept replies" : defaultReplyMode === "replyAll" ? "Reply All (r)" : "Reply (r)"}
              aria-label={defaultReplyMode === "replyAll" ? "Reply All" : "Reply"}
              className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-secondary touch-manipulation shrink-0 ${
                defaultReplyMode === "replyAll" && replyAllRecipients.hasMultiple
                  ? "bg-accent/15 border border-accent/30 text-accent font-semibold"
                  : "text-accent hover:bg-accent/10"
              }`}
            />
            <Button
              variant="secondary"
              iconOnly
              icon={
                defaultReplyMode === "replyAll" ? (
                  <Reply size={16} />
                ) : (
                  <div className="relative flex items-center justify-center">
                    <ReplyAll size={16} className={replyAllRecipients.hasMultiple ? "text-accent" : ""} />
                    {replyAllRecipients.hasMultiple && (
                      <span
                        className="absolute -top-1.5 -right-2 min-w-[15px] h-3.5 px-0.5 rounded-full bg-accent text-white text-[9px] font-bold flex items-center justify-center leading-none ring-1 ring-bg-secondary shadow-xs"
                        aria-label={`${replyAllRecipients.count} recipients`}
                      >
                        {replyAllRecipients.count}
                      </span>
                    )}
                  </div>
                )
              }
              onClick={defaultReplyMode === "replyAll" ? onReply : onReplyAll}
              disabled={noReply}
              title={noReply ? "This sender does not accept replies" : defaultReplyMode === "replyAll" ? "Reply (a)" : "Reply All (a)"}
              aria-label={defaultReplyMode === "replyAll" ? "Reply" : "Reply All"}
              className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-text-secondary touch-manipulation shrink-0 ${
                replyAllRecipients.hasMultiple && defaultReplyMode !== "replyAll"
                  ? "bg-accent/15 border border-accent/30 text-accent font-semibold shadow-xs"
                  : ""
              }`}
            />
            <Button
              variant="secondary"
              iconOnly
              icon={<Forward size={16} />}
              onClick={onForward}
              title="Forward (f)"
              aria-label="Forward (f)"
              className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 hover:text-accent hover:bg-accent/10 transition-all duration-150 active:scale-90 active:translate-y-0.5 touch-manipulation shrink-0"
            />
            <Separator />
          </>
        )}

        {/* Core actions group */}
        <Button
          variant="secondary"
          iconOnly
          icon={<Archive size={17} className="transition-transform group-hover:scale-110 active:scale-90" />}
          onClick={handleArchive}
          title="Archive (e)"
          aria-label="Archive (e)"
          className="hover:text-accent hover:bg-accent/10 active:bg-accent/20 active:text-accent active:scale-90 active:translate-y-0.5 w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 touch-manipulation shrink-0 rounded-lg sm:rounded-md"
        />
        {canDelete && (
          <Button
            variant="secondary"
            iconOnly
            icon={<Trash2 size={16} />}
            onClick={handleDelete}
            title={activeLabel === "trash" ? "Delete permanently (#)" : "Delete (#)"}
            aria-label={activeLabel === "trash" ? "Delete permanently" : "Delete"}
            className="hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10 active:bg-red-500/25 active:text-red-600 dark:active:text-red-400 active:scale-90 active:ring-2 active:ring-red-500/30 w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 touch-manipulation shrink-0"
          />
        )}
        <Button
          variant="secondary"
          iconOnly
          icon={
            thread.isRead ? (
              <Mail size={17} className="transition-transform group-hover:scale-110 active:scale-90" />
            ) : (
              <MailOpen size={17} className="text-accent transition-transform group-hover:scale-110 active:scale-90" />
            )
          }
          onClick={handleToggleRead}
          title={thread.isRead ? "Mark unread" : "Mark read"}
          aria-label={thread.isRead ? "Mark unread" : "Mark read"}
          className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 active:translate-y-0.5 touch-manipulation shrink-0 rounded-lg sm:rounded-md ${
            !thread.isRead
              ? "text-accent bg-accent/15 hover:bg-accent/25 hover:text-accent-hover ring-1 ring-accent/30 active:bg-accent/30 shadow-2xs"
              : "hover:text-accent hover:bg-accent/10 active:bg-accent/20 active:text-accent"
          }`}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={
            <Star
              size={17}
              className={`transition-all duration-200 ${
                thread.isStarred
                  ? "fill-amber-400 text-amber-500 dark:text-amber-400 star-animate drop-shadow-[0_0_8px_rgba(245,158,11,0.6)]"
                  : "transition-transform hover:scale-110 active:scale-95"
              }`}
            />
          }
          onClick={handleToggleStar}
          title={thread.isStarred ? "Unstar (s)" : "Star (s)"}
          aria-label={thread.isStarred ? "Unstar" : "Star"}
          className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-200 active:scale-90 active:bg-amber-500/30 touch-manipulation shrink-0 ${
            thread.isStarred
              ? "text-amber-500 dark:text-amber-400 bg-amber-500/15 hover:bg-amber-500/25 ring-1 ring-amber-500/30 shadow-xs"
              : "hover:text-amber-500 dark:hover:text-amber-400 hover:bg-amber-500/10"
          }`}
        />
        {activeLabel !== "trash" && activeLabel !== "spam" && !thread.labelIds.includes("TRASH") && !thread.labelIds.includes("SPAM") && (
          <Button
            variant="secondary"
            iconOnly
            icon={<Clock size={16} />}
            onClick={() => setShowSnooze(true)}
            title="Snooze (h)"
            className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-95 touch-manipulation shrink-0"
          />
        )}
        <Button
          variant="secondary"
          iconOnly
          icon={<Ban size={16} className={isSpamView ? "text-success" : "transition-transform group-hover:scale-105"} />}
          onClick={handleSpam}
          title={isSpamView ? "Not Spam (!)" : "Report Spam (!)"}
          aria-label={isSpamView ? "Not Spam" : "Report Spam"}
          className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-95 touch-manipulation shrink-0 ${
            isSpamView
              ? "text-success hover:bg-success/15 hover:text-success ring-1 ring-success/30"
              : "hover:text-danger hover:bg-danger/10"
          }`}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={<FolderInput size={16} />}
          onClick={() => {
            if (!activeAccountId) return;
            window.dispatchEvent(new CustomEvent("suitemail-move-to-folder", { detail: { threadIds: [thread.id], accountId: thread.accountId } }));
          }}
          title="Move to folder (v)"
          aria-label="Move to folder"
          className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0"
        />
        <Button
          variant="secondary"
          iconOnly
          icon={
            <Pin
              size={16}
              className={`transition-transform duration-200 ${
                thread.isPinned ? "fill-current -rotate-45 pin-animate text-accent" : "group-hover:-rotate-12"
              }`}
            />
          }
          onClick={handleTogglePin}
          title={thread.isPinned ? "Unpin (p)" : "Pin (p)"}
          aria-label={thread.isPinned ? "Unpin (p)" : "Pin (p)"}
          className={`group w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0 ${
            thread.isPinned
              ? "text-accent bg-accent/15 border border-accent/30 hover:bg-accent/25 hover:text-accent font-semibold shadow-xs ring-1 ring-accent/30"
              : "hover:text-accent hover:bg-accent/10"
          }`}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={<VolumeX size={16} className={thread.isMuted ? "fill-current" : ""} />}
          onClick={handleToggleMute}
          title={thread.isMuted ? "Unmute (m)" : "Mute (m)"}
          aria-label={thread.isMuted ? "Unmute" : "Mute"}
          className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0 ${thread.isMuted ? "text-warning bg-warning/10 hover:bg-warning/20 hover:text-warning" : ""}`}
        />
        {hasFollowUp ? (
          <Button
            variant="secondary"
            iconOnly
            icon={<BellRing size={16} className="fill-current" />}
            onClick={handleCancelFollowUp}
            title="Cancel follow-up reminder"
            aria-label="Cancel follow-up reminder"
            className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0 text-accent bg-accent/10 hover:bg-accent/20 hover:text-accent"
          />
        ) : (
          <Button
            variant="secondary"
            iconOnly
            icon={<BellRing size={16} />}
            onClick={() => setShowFollowUp(true)}
            title="Remind me if no reply"
            aria-label="Remind me if no reply"
            className="w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0"
          />
        )}
        {hasUnsubscribe && (
          <Button
            variant="secondary"
            iconOnly
            icon={<MailMinus size={16} />}
            onClick={handleUnsubscribe}
            title={unsubscribeStatus === "loading" ? "Unsubscribing..." : unsubscribeStatus === "done" ? "Unsubscribed" : "Unsubscribe (u)"}
            aria-label="Unsubscribe"
            className={`w-12 h-12 min-w-[48px] min-h-[48px] sm:w-auto sm:h-auto sm:min-w-0 sm:min-h-0 transition-all duration-150 active:scale-90 touch-manipulation shrink-0 ${unsubscribeStatus === "done" ? "text-success bg-success/10" : ""}`}
          />
        )}

        {/* Spacer */}
        <div className="hidden sm:block ml-auto" />

        {/* Utility group (desktop/tablet only) */}
        <Button variant="secondary" iconOnly icon={<Printer size={15} />} onClick={onPrint} title="Print" className="hidden sm:inline-flex transition-all duration-150 active:scale-95" />
        <Button variant="secondary" iconOnly icon={<Download size={15} />} onClick={onExport} title="Export thread (.eml, .mbox)" className="hidden sm:inline-flex transition-all duration-150 active:scale-95" />
        <Button variant="secondary" iconOnly icon={<ExternalLink size={15} />} onClick={onPopOut} title="Open in new window" className="hidden sm:inline-flex transition-all duration-150 active:scale-95" />
        <Button
          variant="secondary"
          iconOnly
          icon={<ListTodo size={15} className={taskSidebarVisible ? "text-accent" : ""} />}
          onClick={onToggleTaskSidebar}
          title={taskSidebarVisible ? "Hide task panel" : "Show task panel"}
          className={`hidden sm:inline-flex transition-all duration-150 active:scale-95 ${taskSidebarVisible ? "text-accent bg-accent/10 hover:bg-accent/20 hover:text-accent" : ""}`}
        />
        <Button
          variant="secondary"
          iconOnly
          icon={contactSidebarVisible ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          onClick={onToggleContactSidebar}
          title={contactSidebarVisible ? "Hide contact sidebar" : "Show contact sidebar"}
          className={`hidden sm:inline-flex transition-all duration-150 active:scale-95 ${contactSidebarVisible ? "text-accent bg-accent/10 hover:bg-accent/20 hover:text-accent" : ""}`}
        />
      </div>
      </>)}

      <ConfirmDialog isOpen={canDelete && confirmDelete} onClose={()=>setConfirmDelete(false)} onConfirm={()=>{setConfirmDelete(false);handleDelete();}} title="Delete permanently?" message="This conversation will be deleted permanently. This cannot be undone." confirmLabel="Delete permanently" danger />
      <SnoozeDialog
        isOpen={showSnooze}
        onSnooze={handleSnooze}
        onClose={() => setShowSnooze(false)}
      />
      <FollowUpDialog
        isOpen={showFollowUp}
        onSetReminder={handleFollowUp}
        onClose={() => setShowFollowUp(false)}
      />
    </>
  );
}
