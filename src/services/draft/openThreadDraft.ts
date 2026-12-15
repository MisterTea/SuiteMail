import { useComposerStore, type ComposerAttachment } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { peelDraftContract } from "../contracts/contractMessage";
import { getAccount } from "../db/accounts";
import { deleteMessage, getMessagesForThread, type DbMessage } from "../db/messages";
import { deleteThread, getThreadLabelIds, setThreadLabels } from "../db/threads";
import { useThreadStore } from "@/stores/threadStore";
import { getGmailClient } from "../gmail/tokenManager";
import { getDraftFolderPaths, isDraftFolder } from "../gmail/draftDeletion";
import { loadForwardAttachments } from "../attachments/loadForwardAttachments";
import { splitAddressList } from "@/utils/emailUtils";
import { normalizeMessageIdHeader } from "@/utils/emailBuilder";

export async function openThreadDraft(thread: Thread): Promise<void> {
  try {
    const messages = await getMessagesForThread(thread.accountId, thread.id);
    if (messages.length === 0) return;

    let provider: string | undefined = useAccountStore
      .getState()
      .accounts.find((a) => a.id === thread.accountId)?.provider;
    if (!provider) {
      try {
        provider = (await getAccount(thread.accountId))?.provider;
      } catch {
        // Ignore in isolated unit tests where getAccount may not be mocked.
      }
    }

    const isGmail = !provider || provider === "gmail_api" || provider === "gmail";
    let draft: DbMessage | undefined;
    let draftId: string | null = null;

    if (isGmail) {
      try {
        const client = await getGmailClient(thread.accountId);
        const drafts = await client.listDrafts();
        const draftByMessageId = new Map(drafts.map((item) => [item.message.id, item.id]));
        for (let i = messages.length - 1; i >= 0; i--) {
          const candidate = messages[i]!;
          const matchedDraftId = draftByMessageId.get(candidate.id);
          if (matchedDraftId) {
            draft = candidate;
            draftId = matchedDraftId;
            break;
          }
        }
      } catch {
        // Without a provider draft ID, fall back below for standalone drafts only.
      }
      if (!draft) {
        const hasLiveFolder = thread.labelIds.some(
          (l) => l === "INBOX" || l === "SENT" || l === "TRASH" || l === "SPAM",
        );
        if (messages.length === 1 && !hasLiveFolder) {
          draft = messages[0];
        }
      }
    } else {
      const draftFolders = await getDraftFolderPaths(thread.accountId);
      for (let i = messages.length - 1; i >= 0; i--) {
        const candidate = messages[i]!;
        if (isDraftFolder(candidate.imap_folder, draftFolders)) {
          draft = candidate;
          break;
        }
      }
      if (!draft) {
        const hasLiveFolder = thread.labelIds.some(
          (l) => l === "INBOX" || l === "SENT" || l === "TRASH" || l === "SPAM",
        );
        if (messages.length === 1 && !messages[0]!.imap_folder && !hasLiveFolder) {
          draft = messages[0];
        }
      }
      if (draft) {
        draftId = draft.id;
      }
    }

    if (!draft) return;

    let attachments: ComposerAttachment[] = [];
    try {
      attachments = await loadForwardAttachments(thread.accountId, draft.id);
    } catch (err) {
      console.error("Couldn’t load draft attachments", err);
    }

    const to = splitAddressList(draft.to_addresses);
    const cc = splitAddressList(draft.cc_addresses);
    const bcc = splitAddressList(draft.bcc_addresses);

    const draftInReplyTo = normalizeMessageIdHeader(draft.in_reply_to_header);
    const draftReferences = draft.references_header?.trim() || null;
    let inReplyToMessageId: string | null = null;
    if (draftInReplyTo) {
      const matchedParent = messages.find(
        (m) => m.id !== draft.id && normalizeMessageIdHeader(m.message_id_header) === draftInReplyTo,
      );
      inReplyToMessageId = matchedParent?.id ?? draftInReplyTo;
    } else if (draftReferences) {
      const refTokens = draftReferences
        .split(/\s+/)
        .map((tok) => normalizeMessageIdHeader(tok))
        .filter((tok): tok is string => Boolean(tok));
      const lastRef = refTokens[refTokens.length - 1] ?? null;
      if (lastRef) {
        const matchedParent = messages.find(
          (m) => m.id !== draft.id && normalizeMessageIdHeader(m.message_id_header) === lastRef,
        );
        inReplyToMessageId = matchedParent?.id ?? lastRef;
      }
    }

    const isReplyDraft = Boolean(inReplyToMessageId || draftReferences);
    const contract = peelDraftContract(draft.body_html ?? draft.body_text ?? "");
    const composer = useComposerStore.getState();
    composer.openComposer({
      accountId: thread.accountId,
      mode: isReplyDraft ? (cc.length > 0 ? "replyAll" : "reply") : "new",
      to,
      cc,
      bcc,
      subject: draft.subject ?? "",
      bodyHtml: contract.html,
      threadId: thread.id,
      inReplyToMessageId,
      referencesHeader: draftReferences,
      draftId,
      draftMessageId: draft.id,
      attachments,
      contractActive: contract.contractText != null,
      contractText: contract.contractText ?? "",
    });
    composer.setLastSavedAt(draft.date ? draft.date * 1000 : Date.now());
  } catch (error) {
    console.error("Couldn’t open draft", error);
  }
}

/**
 * Remove a discarded stored draft from the local mailbox. Provider deletion does not touch the
 * local copy (and IMAP or unresolved drafts have no provider ID), so the Drafts list would keep
 * showing it until the next full sync. A thread left with no messages is removed as well;
 * otherwise only its DRAFT label is dropped.
 */
export async function deleteStoredDraft(accountId: string, threadId: string, messageId: string): Promise<void> {
  await deleteMessage(accountId, messageId);
  if ((await getMessagesForThread(accountId, threadId)).length > 0) {
    // A reply draft: keep the conversation, but take it out of Drafts.
    const labels = await getThreadLabelIds(accountId, threadId);
    if (labels.includes("DRAFT")) {
      const nextLabels = labels.filter((label) => label !== "DRAFT");
      await setThreadLabels(accountId, threadId, nextLabels);
      // For IMAP/Proton accounts, also clear DRAFT from the CRDT metadata sidecar so
      // a subsequent delta sync cannot resurrect the deleted draft label.
      try {
        const provider =
          useAccountStore.getState().accounts.find((a) => a.id === accountId)?.provider ??
          (await getAccount(accountId))?.provider;
        if (provider === "imap") {
          const { syncConversationLabelsToRemote } = await import("../imap/metadataSidecarSync");
          await syncConversationLabelsToRemote(accountId, threadId, nextLabels);
        }
      } catch {
        // Best-effort sidecar sync (also ignored in isolated unit tests).
      }
    }
    return;
  }
  await deleteThread(accountId, threadId);
  useThreadStore.getState().removeThreads([threadId]);
}
