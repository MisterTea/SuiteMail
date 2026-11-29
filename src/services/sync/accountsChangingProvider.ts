/** Keeps incoming sync and queued actions off a mailbox while its provider and remote IDs are being changed. */
export const accountsChangingProvider = new Set<string>();
