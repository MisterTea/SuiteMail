import { useEffect, useRef } from "react";
import { useUIStore } from "@/stores/uiStore";
import { useThreadStore } from "@/stores/threadStore";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import { useShortcutStore } from "@/stores/shortcutStore";
import { useContextMenuStore } from "@/stores/contextMenuStore";
import { navigateToLabel, navigateToThread, navigateBack, getActiveLabel, getSelectedThreadId } from "@/router/navigate";
import { archiveThread, trashThread, permanentDeleteThread, starThread, spamThread } from "@/services/emailActions";
import { pinThread as pinThreadDb, unpinThread as unpinThreadDb, muteThread as muteThreadDb, unmuteThread as unmuteThreadDb } from "@/services/db/threads";
import { deleteDraftsForThread, deleteDraftsForAccountThread } from "@/services/gmail/draftDeletion";
import { getGmailClient } from "@/services/gmail/tokenManager";
import { getMessagesForThread } from "@/services/db/messages";
import { parseUnsubscribeUrl } from "@/components/email/MessageItem";
import { isSafeUnsubscribeUrl } from "@/services/unsubscribe/unsubscribeManager";
import { platformOpenUrl as openUrl } from "@/platform";
import { refreshMail } from "@/services/gmail/refreshMail";
import {
  focusMailListThread,
  focusedListThreadId,
  getVisibleThreadIds,
  neighborThreadId,
} from "@/services/mailListCursor";

/**
 * Parse a key binding string and check if it matches a keyboard event.
 * Supports formats like: "j", "#", "Ctrl+K", "Ctrl+Shift+E", "Ctrl+Enter"
 */
function matchesKey(binding: string, e: KeyboardEvent): boolean {
  const parts = binding.split("+");
  const key = parts[parts.length - 1]!;
  const needsCtrl = parts.some((p) => p === "Ctrl" || p === "Cmd");
  const needsShift = parts.some((p) => p === "Shift");
  const needsAlt = parts.some((p) => p === "Alt");

  const ctrlMatch = needsCtrl ? (e.ctrlKey || e.metaKey) : !(e.ctrlKey || e.metaKey);
  const shiftMatch = needsShift ? e.shiftKey : !e.shiftKey;
  const altMatch = needsAlt ? e.altKey : !e.altKey;

  // For single character keys, compare case-insensitively
  const keyMatch = key.length === 1
    ? e.key === key || e.key === key.toLowerCase() || e.key === key.toUpperCase()
    : e.key === key;

  return ctrlMatch && shiftMatch && altMatch && keyMatch;
}

/**
 * Build a reverse map: key binding -> action ID.
 * For "g then X" sequences, stores as "g then X" literally.
 */
function buildReverseMap(keyMap: Record<string, string>): {
  singleKey: Map<string, string>;
  twoKeySequences: Map<string, string>; // second key -> action ID (first key is always "g")
  ctrlCombos: Map<string, string>;
} {
  const singleKey = new Map<string, string>();
  const twoKeySequences = new Map<string, string>();
  const ctrlCombos = new Map<string, string>();

  for (const [id, keys] of Object.entries(keyMap)) {
    if (keys.includes(" then ")) {
      // Two-key sequence like "g then i"
      const secondKey = keys.split(" then ")[1]!.trim();
      twoKeySequences.set(secondKey, id);
    } else if (keys.includes("+") && (keys.includes("Ctrl") || keys.includes("Cmd"))) {
      ctrlCombos.set(id, keys);
    } else {
      singleKey.set(keys, id);
    }
  }

  return { singleKey, twoKeySequences, ctrlCombos };
}

// Cached reverse map to avoid rebuilding on every keypress
let cachedKeyMap: Record<string, string> | null = null;
let cachedReverseMap: ReturnType<typeof buildReverseMap> | null = null;

function getCachedReverseMap(keyMap: Record<string, string>): ReturnType<typeof buildReverseMap> {
  if (cachedKeyMap === keyMap && cachedReverseMap) return cachedReverseMap;
  cachedKeyMap = keyMap;
  cachedReverseMap = buildReverseMap(keyMap);
  return cachedReverseMap;
}

/**
 * Global keyboard shortcuts handler (Superhuman-inspired).
 * Uses customizable key bindings from the shortcut store.
 */
const NON_MAIL_LABELS = new Set(["settings", "tasks", "calendar", "attachments", "help"]);

function isNonMailRoute(): boolean {
  const label = getActiveLabel();
  return Boolean(label && NON_MAIL_LABELS.has(label));
}

function isMailListOnlyAction(actionId: string): boolean {
  return (
    (actionId.startsWith("action.") && actionId !== "action.compose") ||
    actionId === "nav.next" ||
    actionId === "nav.prev" ||
    actionId === "nav.open"
  );
}

export function useKeyboardShortcuts() {
  const pendingKeyRef = useRef<string | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      // Close context menu on Escape before any other handling
      if (e.key === "Escape" && useContextMenuStore.getState().menuType) {
        e.preventDefault();
        useContextMenuStore.getState().closeMenu();
        return;
      }

      const target = e.target as HTMLElement;
      const isInputFocused =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable;
      const isModalOrComposerOpen =
        useComposerStore.getState().isOpen ||
        Boolean(document.querySelector('[role="dialog"]'));
      const nonMailRoute = isNonMailRoute();

      const keyMap = useShortcutStore.getState().keyMap;
      const { singleKey, twoKeySequences, ctrlCombos } = getCachedReverseMap(keyMap);

      // Ctrl/Cmd shortcuts work outside text fields. Inside a field, modal/composer,
      // or non-mail page, select-all stays local so Cmd+A doesn't select background threads.
      if (e.ctrlKey || e.metaKey) {
        for (const [actionId, binding] of ctrlCombos) {
          if (matchesKey(binding, e)) {
            if (
              (isInputFocused || isModalOrComposerOpen || nonMailRoute)
              && (actionId === "action.selectAll" || actionId === "action.selectFromHere")
            ) {
              return;
            }
            if (nonMailRoute && isMailListOnlyAction(actionId)) {
              return;
            }
            e.preventDefault();
            executeAction(actionId);
            return;
          }
        }
        // Ctrl+K for command palette (also check binding)
        if (e.key === "k" && !e.shiftKey) {
          const paletteBinding = keyMap["app.commandPalette"];
          if (paletteBinding === "Ctrl+K" || paletteBinding === "/" || !paletteBinding) {
            e.preventDefault();
            window.dispatchEvent(new Event("suitemail-toggle-command-palette"));
            return;
          }
        }
        if (e.key === "Enter") {
          // Send email shortcut handled by composer
          return;
        }
        return;
      }

      // F5 sync works even when input is focused
      if (e.key === "F5") {
        e.preventDefault();
        const syncActionId = singleKey.get("F5");
        if (syncActionId) {
          await executeAction(syncActionId);
        }
        return;
      }

      // Don't process single-key shortcuts when typing in inputs or when a modal/composer is open
      if (isInputFocused) return;
      if (isModalOrComposerOpen && e.key !== "Escape") {
        pendingKeyRef.current = null;
        return;
      }

      const key = e.key;

      // Handle two-key sequences (pending "g" key)
      if (pendingKeyRef.current === "g") {
        pendingKeyRef.current = null;
        if (pendingTimerRef.current) {
          clearTimeout(pendingTimerRef.current);
          pendingTimerRef.current = null;
        }
        const actionId = twoKeySequences.get(key);
        if (actionId) {
          e.preventDefault();
          executeAction(actionId);
          return;
        }
      }

      // Check if "g" starts a two-key sequence
      if (key === "g" && twoKeySequences.size > 0) {
        pendingKeyRef.current = "g";
        pendingTimerRef.current = setTimeout(() => {
          pendingKeyRef.current = null;
        }, 1000);
        return;
      }

      // Arrow keys navigate the thread list when no thread is open full-screen
      // (In split-pane mode or list-only view, arrows move between threads)
      if (!nonMailRoute && (key === "ArrowDown" || key === "ArrowUp")) {
        const selectedId = getSelectedThreadId();
        const paneOff = useUIStore.getState().readingPanePosition === "hidden";
        // Only handle here if no thread is open in full-screen mode
        // (when pane is off and a thread is selected, ThreadView handles arrows for message nav)
        if (!(paneOff && selectedId)) {
          e.preventDefault();
          await executeAction(key === "ArrowDown" ? "nav.next" : "nav.prev");
          return;
        }
      }

      // Single key shortcuts
      let actionId = singleKey.get(key);
      // Delete and Backspace always trigger delete action on mail views
      if (!actionId && !nonMailRoute && (key === "Delete" || key === "Backspace")) {
        actionId = "action.delete";
      }
      if (actionId) {
        if (nonMailRoute && isMailListOnlyAction(actionId)) {
          return;
        }
        e.preventDefault();
        await executeAction(actionId);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}

function listedThreadIds(stored: { id: string }[]): string[] {
  const visible = getVisibleThreadIds();
  return visible.length > 0 ? [...visible] : stored.map((thread) => thread.id);
}

/** The row keyboard actions apply to: the focused list row, otherwise the open thread. */
function actionThreadId(routeId: string | null): string | null {
  return focusedListThreadId() ?? routeId;
}

async function executeAction(actionId: string): Promise<void> {
  if (isNonMailRoute() && isMailListOnlyAction(actionId)) {
    return;
  }
  // The unified view has its own account-scoped thread selection.
  if (getActiveLabel() === "unified") {
    const inlineReply = ["action.reply", "action.replyAll", "action.forward"].includes(actionId);
    if (inlineReply && getSelectedThreadId()) {
      const mode = actionId === "action.reply" ? "default" : actionId === "action.replyAll" ? "replyAll" : "forward";
      window.dispatchEvent(new CustomEvent("suitemail-inline-reply", { detail: { mode } }));
      return;
    }
    if ((actionId.startsWith("action.") && actionId !== "action.compose") || ["nav.next", "nav.prev", "nav.open"].includes(actionId)) return;
  }
  const threads = useThreadStore.getState().threads;
  const selectedId = getSelectedThreadId();
  const activeAccountId = useAccountStore.getState().activeAccountId;
  const listIds = listedThreadIds(threads);
  const cursorId = actionThreadId(selectedId);

  switch (actionId) {
    case "nav.next":
    case "nav.prev": {
      const nextId = neighborThreadId(listIds, cursorId, actionId === "nav.next" ? 1 : -1);
      if (nextId) {
        if (nextId !== selectedId) navigateToThread(nextId);
        focusMailListThread(nextId);
      }
      break;
    }
    case "nav.open": {
      if (cursorId && cursorId !== selectedId) {
        navigateToThread(cursorId);
        focusMailListThread(cursorId);
      } else if (!selectedId && listIds[0]) {
        navigateToThread(listIds[0]);
        focusMailListThread(listIds[0]);
      }
      break;
    }
    case "nav.goInbox": {
      const activeAccount = useAccountStore.getState().accounts.find(
        (a) => a.id === useAccountStore.getState().activeAccountId,
      );
      if (activeAccount?.provider === "ews") {
        navigateToLabel("focused");
      } else {
        navigateToLabel("inbox");
      }
      break;
    }
    case "nav.goStarred":
      navigateToLabel("starred");
      break;
    case "nav.goSent":
      navigateToLabel("sent");
      break;
    case "nav.goDrafts":
      navigateToLabel("drafts");
      break;
    case "nav.goPrimary":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Primary" });
      }
      break;
    case "nav.goUpdates":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Updates" });
      }
      break;
    case "nav.goPromotions":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Promotions" });
      }
      break;
    case "nav.goSocial":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Social" });
      }
      break;
    case "nav.goNewsletters":
      if (useUIStore.getState().inboxViewMode === "split") {
        navigateToLabel("inbox", { category: "Newsletters" });
      }
      break;
    case "nav.goTasks":
      navigateToLabel("tasks");
      break;
    case "nav.goAttachments":
      navigateToLabel("attachments");
      break;
    case "nav.escape": {
      if (useComposerStore.getState().isOpen) {
        if (document.querySelectorAll('[role="dialog"]').length <= 1) {
          document.querySelector<HTMLButtonElement>('[data-testid="composer-save-close"]')?.click();
        }
      } else if (useThreadStore.getState().selectedThreadIds.size > 0) {
        useThreadStore.getState().clearMultiSelect();
      } else if (selectedId) {
        navigateBack();
      }
      break;
    }
    case "action.compose":
      useComposerStore.getState().openComposer();
      break;
    case "action.reply": {
      if (cursorId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        window.dispatchEvent(new CustomEvent("suitemail-inline-reply", { detail: { mode: "default" } }));
      }
      break;
    }
    case "action.replyAll":
      if (cursorId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        window.dispatchEvent(new CustomEvent("suitemail-inline-reply", { detail: { mode: "replyAll" } }));
      }
      break;
    case "action.forward":
      if (cursorId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        window.dispatchEvent(new CustomEvent("suitemail-inline-reply", { detail: { mode: "forward" } }));
      }
      break;
    case "action.archive": {
      const multiIds = useThreadStore.getState().selectedThreadIds;
      if (multiIds.size > 0 && activeAccountId) {
        const ids = [...multiIds];
        for (const id of ids) {
          await archiveThread(activeAccountId, id, []);
        }
      } else if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        await archiveThread(activeAccountId, cursorId, []);
      }
      break;
    }
    case "action.delete": {
      const deleteLabelCtx = getActiveLabel();
      const isTrashView = deleteLabelCtx === "trash";
      if (isTrashView && useAccountStore.getState().accounts.find((a) => a.id === activeAccountId)?.provider === "gmail_api") break;
      const isDraftsView = deleteLabelCtx === "drafts";
      const multiDeleteIds = useThreadStore.getState().selectedThreadIds;
      if (multiDeleteIds.size > 0 && activeAccountId) {
        const ids = [...multiDeleteIds];
        for (const id of ids) {
          if (isTrashView) {
            await permanentDeleteThread(activeAccountId, id, []);
          } else if (isDraftsView) {
            const provider = useAccountStore.getState().accounts.find((a) => a.id === activeAccountId)?.provider;
            if (provider === "gmail_api" || provider === "gmail") {
              try {
                const client = await getGmailClient(activeAccountId);
                await deleteDraftsForThread(client, activeAccountId, id);
                useThreadStore.getState().removeThread(id);
              } catch (err) {
                console.error("Draft delete failed:", err);
              }
            } else {
              try {
                await deleteDraftsForAccountThread(activeAccountId, id);
                useThreadStore.getState().removeThread(id);
              } catch (err) {
                console.error("Draft delete failed:", err);
              }
            }
          } else {
            await trashThread(activeAccountId, id, []);
          }
        }
      } else if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        if (isTrashView) {
          await permanentDeleteThread(activeAccountId, cursorId, []);
        } else if (isDraftsView) {
          const provider = useAccountStore.getState().accounts.find((a) => a.id === activeAccountId)?.provider;
          if (provider === "gmail_api" || provider === "gmail") {
            try {
              const client = await getGmailClient(activeAccountId);
              await deleteDraftsForThread(client, activeAccountId, cursorId);
              useThreadStore.getState().removeThread(cursorId);
            } catch (err) {
              console.error("Draft delete failed:", err);
            }
          } else {
            try {
              await deleteDraftsForAccountThread(activeAccountId, cursorId);
              useThreadStore.getState().removeThread(cursorId);
            } catch (err) {
              console.error("Draft delete failed:", err);
            }
          }
        } else {
          await trashThread(activeAccountId, cursorId, []);
        }
      }
      break;
    }
    case "action.star": {
      if (cursorId && activeAccountId) {
        const thread = threads.find((t) => t.id === cursorId);
        if (thread) {
          if (cursorId !== selectedId) navigateToThread(cursorId);
          await starThread(activeAccountId, cursorId, [], !thread.isStarred);
        }
      }
      break;
    }
    case "action.spam": {
      const isSpamView = getActiveLabel() === "spam";
      const multiSpamIds = useThreadStore.getState().selectedThreadIds;
      if (multiSpamIds.size > 0 && activeAccountId) {
        const ids = [...multiSpamIds];
        for (const id of ids) {
          await spamThread(activeAccountId, id, [], !isSpamView);
        }
      } else if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        await spamThread(activeAccountId, cursorId, [], !isSpamView);
      }
      break;
    }
    case "action.pin": {
      if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        const thread = threads.find((t) => t.id === cursorId);
        if (thread) {
          const newPinned = !thread.isPinned;
          useThreadStore.getState().updateThread(cursorId, { isPinned: newPinned });
          try {
            if (newPinned) {
              await pinThreadDb(activeAccountId, cursorId);
            } else {
              await unpinThreadDb(activeAccountId, cursorId);
            }
          } catch (err) {
            console.error("Pin failed:", err);
            useThreadStore.getState().updateThread(cursorId, { isPinned: !newPinned });
          }
        }
      }
      break;
    }
    case "action.selectAll": {
      useThreadStore.getState().selectAll();
      break;
    }
    case "action.selectFromHere": {
      useThreadStore.getState().selectAllFromHere();
      break;
    }
    case "action.unsubscribe": {
      if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        try {
          const msgs = await getMessagesForThread(activeAccountId, cursorId);
          const unsubMsg = msgs.find((m) => m.list_unsubscribe);
          if (unsubMsg) {
            const url = parseUnsubscribeUrl(unsubMsg.list_unsubscribe!);
            if (url && isSafeUnsubscribeUrl(url)) {
              await openUrl(url);
              const targetThread = threads.find((t) => t.id === cursorId);
              const shouldArchive =
                Boolean(targetThread?.labelIds.includes("INBOX")) &&
                !targetThread?.labelIds.includes("SPAM") &&
                !targetThread?.labelIds.includes("TRASH");
              if (shouldArchive) {
                await archiveThread(activeAccountId, cursorId, []);
              }
            }
          }
        } catch (err) {
          console.error("Unsubscribe failed:", err);
        }
      }
      break;
    }
    case "action.mute": {
      const multiMuteIds = useThreadStore.getState().selectedThreadIds;
      if (multiMuteIds.size > 0 && activeAccountId) {
        const ids = [...multiMuteIds];
        for (const id of ids) {
          const t = threads.find((thread) => thread.id === id);
          if (t?.isMuted) {
            await unmuteThreadDb(activeAccountId, id);
            useThreadStore.getState().updateThread(id, { isMuted: false });
          } else {
            const shouldArchive =
              Boolean(t?.labelIds.includes("INBOX")) &&
              !t?.labelIds.includes("SPAM") &&
              !t?.labelIds.includes("TRASH");
            await muteThreadDb(activeAccountId, id);
            useThreadStore.getState().updateThread(id, { isMuted: true });
            if (shouldArchive) {
              await archiveThread(activeAccountId, id, []);
            }
          }
        }
      } else if (cursorId && activeAccountId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        const thread = threads.find((t) => t.id === cursorId);
        if (thread) {
          if (thread.isMuted) {
            await unmuteThreadDb(activeAccountId, cursorId);
            useThreadStore.getState().updateThread(cursorId, { isMuted: false });
          } else {
            const shouldArchive =
              thread.labelIds.includes("INBOX") &&
              !thread.labelIds.includes("SPAM") &&
              !thread.labelIds.includes("TRASH");
            await muteThreadDb(activeAccountId, cursorId);
            useThreadStore.getState().updateThread(cursorId, { isMuted: true });
            if (shouldArchive) {
              await archiveThread(activeAccountId, cursorId, []);
            }
          }
        }
      }
      break;
    }
    case "action.createTaskFromEmail": {
      if (cursorId) {
        if (cursorId !== selectedId) navigateToThread(cursorId);
        window.dispatchEvent(new CustomEvent("suitemail-extract-task", { detail: { threadId: cursorId } }));
      }
      break;
    }
    case "action.moveToFolder": {
      const multiMoveIds = useThreadStore.getState().selectedThreadIds;
      const moveThreadIds = multiMoveIds.size > 0 ? [...multiMoveIds] : cursorId ? [cursorId] : [];
      if (moveThreadIds.length > 0) {
        window.dispatchEvent(new CustomEvent("suitemail-move-to-folder", { detail: { threadIds: moveThreadIds } }));
      }
      break;
    }
    case "app.commandPalette":
      window.dispatchEvent(new Event("suitemail-toggle-command-palette"));
      break;
    case "app.toggleSidebar":
      useUIStore.getState().toggleSidebar();
      break;
    case "app.askInbox":
      window.dispatchEvent(new Event("suitemail-toggle-ask-inbox"));
      break;
    case "app.help":
      window.dispatchEvent(new Event("suitemail-toggle-shortcuts-help"));
      break;
    case "app.syncFolder": {
      if (activeAccountId) {
        const currentLabel = getActiveLabel();
        useUIStore.getState().setSyncingFolder(currentLabel);
        refreshMail([activeAccountId]);
      }
      break;
    }
  }
}
