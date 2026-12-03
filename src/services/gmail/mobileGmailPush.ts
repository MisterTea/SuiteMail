import { Capacitor } from "@capacitor/core";
import { androidBackgroundMail } from "@/platform/androidBackgroundMail";
import { iosNative } from "@/platform/ios";
import { getAccount, getAllAccounts } from "../db/accounts";
import { getDb } from "../db/connection";
import { getSetting, setSetting } from "../db/settings";
import { requestMailNotificationPermission } from "../notifications/notificationManager";
import { GMAIL_PUSH_SETTING_PREFIX } from "../notifications/notificationPreferences";
import { authorizeAndroidPushIdentity } from "./androidGoogleAuth";
import { GmailApiError } from "./client";
import { requestMailboxSync } from "./syncManager";
import { getGmailClient } from "./tokenManager";

const relay = "https://suitemail-push-relay.jgmath2000.workers.dev";
const topic = "projects/suiteleaf/topics/suitemail-mailbox-changes";
const oneDay = 24 * 60 * 60 * 1000;
const busy = new Set<string>();
let lastMaintenance = 0;

interface Registration {
  enabled: boolean;
  key: string;
  token: string;
  expiration: number;
}

function decodeRegistration(raw: string | null): Registration | null {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as Partial<Registration>;
    if (typeof state.enabled === "boolean" && typeof state.key === "string" && /^[\w-]{43}$/.test(state.key)
        && typeof state.token === "string" && typeof state.expiration === "number") return state as Registration;
  } catch { /* An incomplete local record can be re-created. */ }
  return null;
}

function request(path: string, options: RequestInit = {}) {
  return fetch(`${relay}${path}`, { ...options, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000) });
}

function changeRegistration(method: "PUT" | "DELETE", key: string, token?: string) {
  return request("/v1/registrations", {
    method, headers: { Authorization: `Registration ${key}`, "Content-Type": "application/json" },
    body: token ? JSON.stringify({ token }) : undefined,
  });
}

function pushToken() {
  return Capacitor.getPlatform() === "android" ? androidBackgroundMail().pushToken() : iosNative.pushToken();
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function watch(accountId: string): Promise<number> {
  const client = await getGmailClient(accountId);
  try {
    const result = await client.request<{ expiration: string }>("/watch", {
      method: "POST", body: JSON.stringify({ topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "include" }),
    });
    const expiry = Number(result.expiration);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error("Gmail returned an invalid watch expiration.");
    return expiry;
  } catch (failure) {
    if (failure instanceof GmailApiError && (failure.status === 403 || failure.status === 400)) {
      throw new Error("Google could not enable push for this mailbox. Regular mail checks are still available.");
    }
    throw failure;
  }
}

async function removeRegistration(accountId: string, state: Registration) {
  const key = GMAIL_PUSH_SETTING_PREFIX + accountId;
  // Persist the opt-out before contacting the relay so an offline device stops acting on pushes immediately.
  const disabled = JSON.stringify({ ...state, enabled: false });
  await setSetting(key, disabled);
  try {
    const response = await changeRegistration("DELETE", state.key);
    if (!response.ok) return;
    const db = await getDb();
    await db.execute("DELETE FROM settings WHERE key=$1 AND value=$2", [key, disabled]);
  } catch { /* Retry the deletion when the app next becomes active. */ }
}

export async function gmailPushEnabled(accountId: string): Promise<boolean> {
  return decodeRegistration(await getSetting(GMAIL_PUSH_SETTING_PREFIX + accountId))?.enabled ?? false;
}

export async function triggerForegroundGmailPushSync(): Promise<number> {
  const accounts = await getAllAccounts();
  let triggered = 0;
  for (const account of accounts) {
    if (!account.is_active || (account.provider !== "gmail_api" && account.provider !== "gmail")) continue;
    if (!await gmailPushEnabled(account.id)) continue;
    requestMailboxSync(account.id);
    triggered++;
  }
  return triggered;
}

export async function setGmailPushEnabled(accountId: string, enabled: boolean): Promise<void> {
  const platform = Capacitor.getPlatform();
  if (platform !== "ios" && platform !== "android") return;
  if (busy.has(accountId)) throw new Error("Push setup is already running for this account.");
  busy.add(accountId);
  try {
    const key = GMAIL_PUSH_SETTING_PREFIX + accountId;
    const previous = decodeRegistration(await getSetting(key));
    if (!enabled) {
      if (previous) await removeRegistration(accountId, previous);
      return;
    }
    const account = await getAccount(accountId);
    if (!account || !account.is_active || account.provider !== "gmail_api") throw new Error("Choose an active Gmail mailbox.");
    if (platform === "android" && !(await androidBackgroundMail().status()).enabled) {
      throw new Error("Enable background sync before turning on faster Gmail alerts.");
    }
    // Check the relay first so an unconfigured deployment never prompts for Google identity or platform permissions.
    const status = await request("/v1/status");
    if (!status.ok) throw new Error("Could not reach the mobile push relay.");
    const capabilities: { topic: string; platforms: string[] } = await status.json();
    if (capabilities.topic !== topic || !capabilities.platforms.some(value => value.startsWith(platform))) {
      throw new Error("Mobile push is not available for this platform yet.");
    }
    if (!await requestMailNotificationPermission()) throw new Error("Allow SuiteMail notifications in device settings first.");
    const device = await pushToken();
    if (!capabilities.platforms.includes(device.platform)) throw new Error("Push is not configured for this build.");
    const proof = platform === "android" ? await authorizeAndroidPushIdentity(account.email) : await iosNative.authorizePushIdentity({ email: account.email });
    const state: Registration = { enabled: false, key: previous?.key ?? randomKey(), token: device.token, expiration: 0 };
    await setSetting(key, JSON.stringify(state));
    try {
      const response = await request("/v1/registrations", {
        method: "POST", headers: { Authorization: `Bearer ${proof.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ key: state.key, token: state.token, platform: device.platform, identityKind: proof.kind, email: account.email }),
      });
      if (response.status === 403) throw new Error("Google could not verify this mailbox for the push relay. Use the same Gmail account.");
      if (!response.ok) throw new Error("Could not register this device with the push relay.");
      const expiration = await watch(accountId);
      const stillActive = await getAccount(accountId);
      if (!stillActive?.is_active || stillActive.provider !== "gmail_api" || stillActive.email !== account.email) {
        throw new Error("The Gmail account changed during push setup.");
      }
      await setSetting(key, JSON.stringify({ ...state, enabled: true, expiration }));
    } catch (failure) {
      await removeRegistration(accountId, state).catch(() => {});
      throw failure;
    }
  } finally {
    busy.delete(accountId);
  }
}

export async function maintainMobileGmailPush(): Promise<void> {
  const platform = Capacitor.getPlatform();
  if ((platform !== "ios" && platform !== "android") || Date.now() - lastMaintenance < 60_000) return;
  lastMaintenance = Date.now();
  const db = await getDb();
  const rows = await db.select<{ id: string; value: string; active: number }[]>(`
    SELECT substr(s.key, length($1) + 1) AS id, s.value, COALESCE(a.is_active, 0) AS active
    FROM settings s LEFT JOIN accounts a ON s.key=$1 || a.id AND a.provider='gmail_api'
    WHERE substr(s.key, 1, length($1))=$1
  `, [GMAIL_PUSH_SETTING_PREFIX]);
  let device: Awaited<ReturnType<typeof pushToken>> | undefined;
  for (const row of rows) {
    const state = decodeRegistration(row.value);
    if (!state || busy.has(row.id)) continue;
    const key = GMAIL_PUSH_SETTING_PREFIX + row.id;
    busy.add(row.id);
    try {
      if (!row.active || !state.enabled) {
        await removeRegistration(row.id, state);
        continue;
      }
      device ??= await pushToken();
      const due = state.expiration <= Date.now() + oneDay;
      if (!due && state.token === device.token) continue;
      const response = await changeRegistration("PUT", state.key, device.token);
      if (response.status === 404) {
        await db.execute("DELETE FROM settings WHERE key=$1 AND value=$2", [key, row.value]);
        continue;
      }
      if (!response.ok) continue;
      const expiration = due ? await watch(row.id) : state.expiration;
      const updated = JSON.stringify({ ...state, token: device.token, expiration });
      await db.execute("UPDATE settings SET value=$1 WHERE key=$2 AND value=$3", [updated, key, row.value]);
    } catch { /* The foreground and native background checks can retry independently. */ }
    finally { busy.delete(row.id); }
  }
}
