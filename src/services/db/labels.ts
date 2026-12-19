import { getDb } from "./connection";
import { getGmailClient } from "@/services/gmail/tokenManager";
import { getAccount } from "./accounts";
import { categoryLabelId } from "@/services/microsoft/graphModel";

export const IMAP_METADATA_LABEL_PREFIX = "label:";

export function imapMetadataLabelId(name: string): string {
  return `${IMAP_METADATA_LABEL_PREFIX}${name.trim()}`;
}

export function imapMetadataLabelName(labelId: string): string | null {
  if (!labelId.startsWith(IMAP_METADATA_LABEL_PREFIX)) return null;
  const name = labelId.slice(IMAP_METADATA_LABEL_PREFIX.length).trim();
  return name.length > 0 ? name : null;
}

export interface DbLabel {
  id: string;
  account_id: string;
  name: string;
  type: string;
  color_bg: string | null;
  color_fg: string | null;
  visible: number;
  sort_order: number;
  imap_folder_path: string | null;
  imap_special_use: string | null;
}

export async function getLabelsForAccount(
  accountId: string,
): Promise<DbLabel[]> {
  const db = await getDb();
  return db.select<DbLabel[]>(
    "SELECT * FROM labels WHERE account_id = $1 ORDER BY sort_order ASC, name ASC",
    [accountId],
  );
}

export async function upsertLabel(label: {
  id: string;
  accountId: string;
  name: string;
  type: string;
  colorBg?: string | null;
  colorFg?: string | null;
  imapFolderPath?: string | null;
  imapSpecialUse?: string | null;
}): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO labels (id, account_id, name, type, color_bg, color_fg, imap_folder_path, imap_special_use)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT(account_id, id) DO UPDATE SET
       name = $3, type = $4, color_bg = $5, color_fg = $6,
       imap_folder_path = COALESCE($7, imap_folder_path),
       imap_special_use = COALESCE($8, imap_special_use)`,
    [
      label.id,
      label.accountId,
      label.name,
      label.type || "user",
      label.colorBg ?? null,
      label.colorFg ?? null,
      label.imapFolderPath ?? null,
      label.imapSpecialUse ?? null,
    ],
  );
}

export async function deleteLabelsForAccount(
  accountId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute("DELETE FROM labels WHERE account_id = $1", [accountId]);
}

export async function getThreadIdsWithLabel(
  accountId: string,
  labelId: string,
): Promise<string[]> {
  const db = await getDb();
  const rows = await db.select<{ thread_id: string }[]>(
    "SELECT thread_id FROM thread_labels WHERE account_id = $1 AND label_id = $2",
    [accountId, labelId],
  );
  return rows.map((row) => row.thread_id);
}

export async function deleteLabel(
  accountId: string,
  labelId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    "DELETE FROM thread_labels WHERE account_id = $1 AND label_id = $2",
    [accountId, labelId],
  );
  await db.execute(
    "DELETE FROM labels WHERE account_id = $1 AND id = $2",
    [accountId, labelId],
  );
}

export async function updateLabelSortOrder(
  accountId: string,
  labelOrders: { id: string; sortOrder: number }[],
): Promise<void> {
  const db = await getDb();
  await Promise.all(
    labelOrders.map(({ id, sortOrder }) =>
      db.execute(
        "UPDATE labels SET sort_order = $1 WHERE account_id = $2 AND id = $3",
        [sortOrder, accountId, id],
      ),
    ),
  );
}

const SYSTEM_OR_SYNTHETIC_LABEL_IDS = new Set([
  "INBOX",
  "SENT",
  "TRASH",
  "SPAM",
  "DRAFT",
  "STARRED",
  "UNREAD",
  "IMPORTANT",
  "CHAT",
  "SNOOZED",
  "FOCUSED",
  "archive",
]);

function isSystemOrSyntheticLabelId(value: string): boolean {
  return (
    !value ||
    SYSTEM_OR_SYNTHETIC_LABEL_IDS.has(value) ||
    value.startsWith("CATEGORY_") ||
    value.startsWith("category:") ||
    value.startsWith("imap_label:") ||
    value.startsWith("folder-")
  );
}

/**
 * Resolve a label ID or display name to the account's canonical label ID.
 * If `labelIdOrName` is already a system/synthetic ID or matches an existing label's ID,
 * it is returned unchanged. If it matches an existing label's name (case-insensitive),
 * that label's canonical ID is returned (e.g. "news" -> "Label_42").
 */
export async function resolveLabelIdForAccount(
  accountId: string,
  labelIdOrName: string,
): Promise<string> {
  if (isSystemOrSyntheticLabelId(labelIdOrName)) {
    return labelIdOrName;
  }

  let existing: DbLabel[];
  try {
    existing = await getLabelsForAccount(accountId);
  } catch {
    return labelIdOrName;
  }

  if (!Array.isArray(existing) || existing.length === 0) {
    return labelIdOrName;
  }

  const byId = existing.find((l) => l.id === labelIdOrName);
  if (byId) {
    return byId.id;
  }

  const trimmedLower = labelIdOrName.trim().toLowerCase();
  const byName = existing.find((l) => l.name.toLowerCase() === trimmedLower);
  if (byName) {
    return byName.id;
  }

  return labelIdOrName;
}

/**
 * Ensure a label or folder exists for the account.
 * Returns the existing ID if found (by ID or case-insensitive name match),
 * or creates a new label/folder and returns its ID.
 */
export async function ensureLabelOrFolder(
  accountId: string,
  folderName: string,
): Promise<string> {
  const trimmed = folderName.trim();
  if (!trimmed) {
    throw new Error("Folder name cannot be empty");
  }

  const existing = await getLabelsForAccount(accountId);
  const foundById = existing.find((l) => l.id === trimmed);
  if (foundById) {
    return foundById.id;
  }
  const found = existing.find(
    (l) => l.name.toLowerCase() === trimmed.toLowerCase(),
  );
  if (found) {
    return found.id;
  }

  // Create new label locally and in remote provider if available
  let newId = `label_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const account = await getAccount(accountId).catch(() => null);

  if (account?.provider === "ews" || account?.provider === "msgraph") {
    newId = categoryLabelId(trimmed);
  } else if (account?.provider === "imap") {
    newId = imapMetadataLabelId(trimmed);
  } else {
    try {
      const client = await getGmailClient(accountId);
      if (client) {
        const remote = await client.createLabel(trimmed);
        if (remote?.id) {
          newId = remote.id;
        }
      }
    } catch {
      // Best effort remote creation for Gmail accounts; offline fallback to local ID
    }
  }

  await upsertLabel({
    id: newId,
    accountId,
    name: trimmed,
    type: "user",
  });

  return newId;
}
