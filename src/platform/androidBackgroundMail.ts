import type { PluginListenerHandle } from "@capacitor/core";
import { registerPluginOnce } from "./pluginRegistry";

export interface BackgroundMailStatus {
  enabled: boolean; intervalMinutes: number; lastAttempt: number; lastSuccess: number; lastError: string; queuedThreads: number;
  batteryOptimizationIgnored?: boolean; backfillLastSuccess?: number; backfillLastError?: string;
}

export interface CachedBackgroundThread { accountId: string; threadId: string; version: string; thread: import("@/services/gmail/client").GmailThread | null }

export interface NativeScheduledSendResult { sent: number; failed: number }

export interface AndroidBackgroundMailPlugin {
  status(): Promise<BackgroundMailStatus>;
  configure(options: { enabled: boolean }): Promise<BackgroundMailStatus>;
  pushToken(): Promise<{ token: string; platform: "android" }>;
  requestUnrestrictedBattery(): Promise<void>;
  pending(): Promise<{ entries: CachedBackgroundThread[] }>;
  acknowledge(entry: { accountId: string; threadId: string; version: string }): Promise<{ removed: boolean }>;
  runDueScheduledSends(): Promise<NativeScheduledSendResult>;
  addListener(eventName: "gmailPush", listener: () => void): Promise<PluginListenerHandle>;
}

/**
 * The Android "BackgroundMail" Capacitor plugin, shared by background sync and scheduled send. Registered on first
 * use, which only happens on Android (iOS has no plugin of that name).
 */
export function androidBackgroundMail(): AndroidBackgroundMailPlugin {
  return registerPluginOnce<AndroidBackgroundMailPlugin>("BackgroundMail");
}
