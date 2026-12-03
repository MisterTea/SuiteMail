/**
 * Explicit allowlist of `settings` table keys synced across devices via IMAP `.settings/general`.
 * Any key not listed here stays device-local by default so future local state, sync cursors,
 * migration flags, or per-device overrides cannot accidentally leak across devices.
 */
export const SYNCED_GENERAL_SETTINGS = new Set([
  // Privacy & security
  "block_remote_images",
  "phishing_detection_enabled",
  "phishing_sensitivity",
  // PGP identity
  "pgp_public_key",
  "pgp_private_key",
  "pgp_armored_public_key",
  "pgp_armored_private_key",
  "pgp_fingerprint",
  "pgp_email",
  // Global composing & reading defaults (per-mailbox `<key>:<accountId>` overrides stay local)
  "undo_send_delay_seconds",
  "send_and_archive",
  "default_reply_mode",
  "mark_as_read_behavior",
  "send_check_attachment",
  "send_check_external",
  "send_check_reply_all",
  // OAuth client config & keyboard shortcuts
  "google_client_id",
  "google_client_secret",
  "custom_shortcuts",
  "global_compose_shortcut",
]);

export function isDeviceSetting(key: string): boolean {
  return !SYNCED_GENERAL_SETTINGS.has(key);
}

export function syncableSettings(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => SYNCED_GENERAL_SETTINGS.has(key)));
}
