import { getAttachmentsForMessage, type DbAttachment } from "../db/attachments";
import { readAttachmentBytes } from "./readAttachmentBytes";
import type { ComposerAttachment } from "@/stores/composerStore";

export type ForwardAttachmentSource = Pick<
  DbAttachment,
  "message_id" | "account_id" | "gmail_attachment_id" | "imap_part_id" | "local_path"
>;

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * Load all non-inline attachments for a message and hydrate their base64 content
 * so forwarding preserves the actual attachment bytes across all providers.
 */
export async function loadForwardAttachments(
  accountId: string,
  messageId: string,
): Promise<ComposerAttachment[]> {
  const dbAtts = await getAttachmentsForMessage(accountId, messageId);
  const nonInline = dbAtts.filter((a) => !a.is_inline && a.filename);
  if (nonInline.length === 0) return [];

  return Promise.all(
    nonInline.map(async (a): Promise<ComposerAttachment> => {
      const source: ForwardAttachmentSource = {
        message_id: a.message_id,
        account_id: a.account_id,
        gmail_attachment_id: a.gmail_attachment_id,
        imap_part_id: a.imap_part_id,
        local_path: a.local_path,
      };
      let content = "";
      let size = a.size ?? 0;
      try {
        const bytes = await readAttachmentBytes(source);
        if (bytes) {
          content = bytesToBase64(bytes);
          if (size === 0) size = bytes.byteLength;
        }
      } catch (err) {
        console.error(`Failed to fetch forwarded attachment "${a.filename}":`, err);
      }
      return {
        id: crypto.randomUUID(),
        filename: a.filename ?? "attachment",
        mimeType: a.mime_type ?? "application/octet-stream",
        size,
        content,
        sourceAttachment: source,
      };
    }),
  );
}
