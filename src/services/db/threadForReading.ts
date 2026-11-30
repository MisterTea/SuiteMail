import { getThreadIdForImapMessage } from "./messages";
import { getThreadById } from "./threads";

export async function getThreadForReading(accountId: string, threadId: string) {
  let row = await getThreadById(accountId, threadId);
  // Native Android IMAP notifications identify the message by folder and UID.
  const imapMessage = /^imap:(.+):(\d+)$/.exec(threadId);
  if (!row && imapMessage) {
    const conversationId = await getThreadIdForImapMessage(accountId, imapMessage[1]!, Number(imapMessage[2]));
    if (conversationId) row = await getThreadById(accountId, conversationId);
  }
  // Sync can create a thread row before storing its messages.
  return row?.latest_message_id === null ? undefined : row;
}
