import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import type { Thread } from "@/stores/threadStore";
import { peelDraftContract } from "../contracts/contractMessage";
import { getAccount } from "../db/accounts";
import { deleteMessage, getMessagesForThread, type DbMessage } from "../db/messages";
import { deleteThread, getThreadLabelIds, setThreadLabels } from "../db/threads";
import { useThreadStore } from "@/stores/threadStore";
import { getGmailClient } from "../gmail/tokenManager";
import { getDraftFolderPaths, isDraftFolder } from "../gmail/draftDeletion";

const addresses = (raw: string | null) => (raw ?? "").split(",").map((address) => address.trim()).filter(Boolean);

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

    const contract = peelDraftContract(draft.body_html ?? draft.body_text ?? "");
    const composer = useComposerStore.getState();
    composer.openComposer({
      accountId: thread.accountId,
      mode: "new",
      to: addresses(draft.to_addresses),
      cc: addresses(draft.cc_addresses),
      bcc: addresses(draft.bcc_addresses),
      subject: draft.subject ?? "",
      bodyHtml: contract.html,
      threadId: thread.id,
      draftId,
      draftMessageId: draft.id,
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
    if (labels.includes("DRAFT")) await setThreadLabels(accountId, threadId, labels.filter((label) => label !== "DRAFT"));
    return;
  }
  await deleteThread(accountId, threadId);
  useThreadStore.getState().removeThreads([threadId]);
}
