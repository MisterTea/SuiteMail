import { isIOS } from "@/platform/ios";
import { decodeHTML } from "entities/decode";
import { saveIOSDraft } from "@/services/draft/iosDrafts";
import { useComposerStore, type ComposerState } from "@/stores/composerStore";
import { createDraft as createDraftAction, updateDraft as updateDraftAction } from "@/services/emailActions";
import { buildRawEmail, buildReplyThreadingHeaders, mergeReplyThreadingHeaders } from "@/utils/emailBuilder";
import { getMessageById } from "@/services/db/messages";
import { useAccountStore } from "@/stores/accountStore";
import { embedDraftContract } from "@/services/contracts/contractMessage";
import { readAttachmentBytes } from "@/services/attachments/readAttachmentBytes";
import { bytesToBase64 } from "@/services/attachments/loadForwardAttachments";

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribe: (() => void) | null = null;
let currentAccountId: string | null = null;

const DEBOUNCE_MS = 3000;
let pendingSave: Promise<void> = Promise.resolve();
let session = 0;

export function hasDraftContent(state: ComposerState): boolean {
  const { bodyHtml, replyHeaders } = state;
  if (
    decodeHTML(bodyHtml.replace(/<[^>]*>/g, "")).replace(/[\u200B\uFEFF]/g, "").trim() ||
    /<(?:img|hr)\b/i.test(bodyHtml) ||
    state.attachments.length > 0 ||
    state.contractText.trim()
  ) return true;

  return state.subject.trim() !== (replyHeaders?.subject.trim() ?? "") ||
    (["to", "cc", "bcc"] as const).some((field) => {
      const original = replyHeaders?.[field] ?? [];
      return state[field].length !== original.length ||
        state[field].some((address, index) => address !== original[index]);
    });
}

async function saveDraft(expectedSession: number): Promise<void> {
  if (expectedSession !== session) return;
  const state = useComposerStore.getState();
  // Capture the accountId at save time to avoid mismatch if user switches accounts during debounce
  const accountId = currentAccountId;
  if (!state.isOpen || !accountId) return;

  const accounts = useAccountStore.getState().accounts;
  const account = accounts.find((a) => a.id === accountId);
  if (!account) return;

  if (!hasDraftContent(state)) return;

  state.setIsSaving(true);

  try {
    if (isIOS()) {
      const id = await saveIOSDraft(accountId, state);
      if (expectedSession === session) state.setDraftId(id);
    } else {
      let parentHeaders: { inReplyTo?: string; references?: string } = {};
      if (state.inReplyToMessageId) {
        try {
          const parentMsg = await getMessageById(accountId, state.inReplyToMessageId);
          if (parentMsg) {
            parentHeaders = buildReplyThreadingHeaders(parentMsg);
          }
        } catch {
          // Fall back to direct Message-ID / referencesHeader below
        }
      }
      const threadingHeaders =
        state.inReplyToMessageId || state.referencesHeader
          ? mergeReplyThreadingHeaders(parentHeaders, state.inReplyToMessageId, state.referencesHeader)
          : {};

      const resolvedAttachments = state.attachments.length > 0
        ? await Promise.all(
            state.attachments.map(async (a) => {
              if (!a.content && a.sourceAttachment) {
                const bytes = await readAttachmentBytes(a.sourceAttachment);
                if (bytes) {
                  return {
                    filename: a.filename,
                    mimeType: a.mimeType,
                    content: bytesToBase64(bytes),
                    size: bytes.byteLength,
                  };
                }
              }
              return {
                filename: a.filename,
                mimeType: a.mimeType,
                content: a.content,
                size: a.size,
              };
            }),
          )
        : undefined;
      const missingAtt = resolvedAttachments?.find((a) => !a.content && a.size > 0);
      if (missingAtt) {
        throw new Error(`Could not load attachment "${missingAtt.filename}" for draft save`);
      }

      const raw = buildRawEmail({
        from: state.fromEmail ?? account.email,
        cc: state.cc.length ? state.cc : undefined,
        bcc: state.bcc.length ? state.bcc : undefined,
        ...threadingHeaders,
        to: state.to.length > 0 ? state.to : [""],
        subject: state.subject,
        htmlBody: embedDraftContract(
          [state.bodyHtml, state.quotedHtml, state.signatureHtml].filter(Boolean).join("<br><br>"),
          state.contractActive ? state.contractText : "",
        ),
        threadId: state.threadId ?? undefined,
        attachments: resolvedAttachments?.map(({ filename, mimeType, content }) => ({
          filename,
          mimeType,
          content,
        })),
      });

      const result = state.draftId
        ? await updateDraftAction(accountId, state.draftId, raw, state.threadId ?? undefined)
        : await createDraftAction(accountId, raw, state.threadId ?? undefined);
      if (!result.success) throw new Error(state.draftId ? "Could not update draft" : "Could not create draft");
      if (expectedSession !== session) return;
      if (result.data && typeof result.data === "object" && "draftId" in result.data && typeof result.data.draftId === "string") {
        state.setDraftId(result.data.draftId);
      }
    }

    if (expectedSession !== session) return;
    const latest = useComposerStore.getState();
    if (latest.bodyHtml === state.bodyHtml && latest.subject === state.subject && latest.to === state.to && latest.cc === state.cc && latest.bcc === state.bcc && latest.attachments === state.attachments && latest.contractText === state.contractText && latest.contractActive === state.contractActive && latest.fromEmail === state.fromEmail && latest.quotedHtml === state.quotedHtml && latest.signatureHtml === state.signatureHtml) {
      state.setLastSavedAt(Date.now());
    }
    window.dispatchEvent(new CustomEvent("draft-count-changed"));
    window.dispatchEvent(new CustomEvent("suitemail-sync-done"));
  } catch (err) {
    console.error("Failed to auto-save draft:", err);
    if (expectedSession === session) window.dispatchEvent(new CustomEvent("composer-save-error"));
    throw err;
  } finally {
    if (expectedSession === session) state.setIsSaving(false);
  }
}

function scheduleSave(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void queueSave().catch(() => { /* UI receives composer-save-error. */ });
  }, DEBOUNCE_MS);
}

function queueSave(): Promise<void> {
  const expectedSession = session;
  // Serialize creates/updates so a quick close cannot race the first create.
  pendingSave = pendingSave.catch(() => {}).then(() => saveDraft(expectedSession));
  return pendingSave;
}

/** Persist the latest state before closing; failures leave the editor open. */
export async function flushAutoSave(): Promise<void> {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  await queueSave();
}

/** Cancel the debounce and let an already-started create finish before deletion. */
export async function waitForPendingAutoSave(): Promise<void> {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  await pendingSave.catch(() => {});
}

/**
 * Start watching composerStore changes and auto-saving drafts.
 */
export function startAutoSave(accountId: string): void {
  stopAutoSave();
  currentAccountId = accountId;

  // Subscribe to store changes — trigger debounced save on any field change
  unsubscribe = useComposerStore.subscribe(
    (state, prevState) => {
      if (!state.isOpen) return;
      // Only save when content-relevant fields change
      if (
        state.bodyHtml !== prevState.bodyHtml ||
        state.subject !== prevState.subject ||
        state.to !== prevState.to ||
        state.cc !== prevState.cc ||
        state.bcc !== prevState.bcc ||
        state.attachments !== prevState.attachments ||
        state.contractText !== prevState.contractText ||
        state.contractActive !== prevState.contractActive ||
        state.fromEmail !== prevState.fromEmail ||
        state.quotedHtml !== prevState.quotedHtml ||
        state.signatureHtml !== prevState.signatureHtml
      ) {
        state.setLastSavedAt(null);
        scheduleSave();
      }
    },
  );
}

/**
 * Stop auto-saving and clean up.
 */
export function stopAutoSave(): void {
  session++;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  currentAccountId = null;
}
