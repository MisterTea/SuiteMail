import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "./fixtures";
import { FakeServer } from "./fakeServer";
import { getElectronBridgeScript } from "./electronBridge";

/**
 * Tapping a new-mail notification can open a thread the app hasn't stored yet. The reading pane must show a loading
 * state (not an empty "Select an email" pane) and swap to the thread when sync stores it.
 * The thread-fetch itself is covered against FakeGmail in src/services/gmail/notificationThreadFetch.sim.test.ts.
 */
test("a notification thread loads when sync stores it and trash returns to Inbox", async ({ page }, testInfo) => {
  const server = new FakeServer(3334);
  await server.start();
  try {
    await page.addInitScript(`${getElectronBridgeScript(3334)}
      (() => {
        const invoke = window.supermail.invoke;
        // Keep the targeted sync slow so the loading state stays visible.
        window.supermail.invoke = async (cmd, args = {}) => {
          if (cmd.startsWith('imap_')) await new Promise((resolve) => setTimeout(resolve, 6000));
          return invoke(cmd, args);
        };
      })();
    `);
    await page.goto("http://localhost:1420/#/mail/inbox/thread/t-from-notification");

    const loading = page.getByTestId("thread-loading");
    await expect(loading).toBeVisible();
    await expect(loading).toContainText("Loading message…");
    await expect(page.getByText("Select an email to read")).toHaveCount(0);
    await expect(loading.getByRole("button", { name: "Back" })).toBeVisible();
    await testInfo.attach("loading-state", { body: await page.screenshot(), contentType: "image/png" });

    // Sync stores the message while we wait.
    server.db.exec(`
      INSERT OR REPLACE INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_read, is_filtered)
      VALUES ('t-from-notification', 'acc-test-1', 'Lunch tomorrow?', 'Are you free at noon?', 1700000500, 1, 0, 1);
      INSERT OR REPLACE INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, subject, snippet, body_html, body_text, date, is_read, body_cached)
      VALUES ('m-from-notification', 'acc-test-1', 't-from-notification', 'friend@example.com', 'A Friend', 'user@test.com', 'Lunch tomorrow?', 'Are you free at noon?', '<p>Are you free at noon?</p>', 'Are you free at noon?', 1700000500, 0, 1);
      INSERT OR REPLACE INTO thread_labels (thread_id, account_id, label_id) VALUES ('t-from-notification', 'acc-test-1', 'INBOX');
    `);
    await page.evaluate(() => window.dispatchEvent(new Event("suitemail-sync-progress")));

    await expect(page.getByTestId("thread-loading")).toHaveCount(0);
    await expect(page.locator("[data-thread-messages]")).toContainText("friend@example.com");

    await page.getByRole("button", { name: /^(Delete|Trash)$/ }).click();
    await expect(page).toHaveURL(/#\/mail\/inbox$/);
  } finally {
    await server.stop();
  }
});

test("a deep-linked thread that never shows up ends in a friendly state with a way out", async ({ page }) => {
  const server = new FakeServer(3334);
  await server.start();
  try {
    await page.addInitScript(getElectronBridgeScript(3334));
    await page.goto("http://localhost:1420/#/mail/inbox/thread/t-deleted-remotely");

    const ended = page.locator("[data-testid=thread-gone], [data-testid=thread-load-failed]");
    await expect(ended).toBeVisible({ timeout: 30_000 });
    await ended.getByRole("button", { name: "Go to inbox" }).click();
    await expect(page).toHaveURL(/#\/mail\/inbox/);
  } finally {
    await server.stop();
  }
});

const sdk = process.env.ANDROID_HOME || path.join(os.homedir(), "Library/Android/sdk");
const adb = path.join(sdk, "platform-tools", "adb");
const serial = process.env.ANDROID_SERIAL || "emulator-5554";

test("Android: tapping a notification whose thread isn't stored opens the loading state (real intent path)", async ({ page }, testInfo) => {
  test.skip(process.env.SUITEMAIL_ANDROID !== "1", "Requires the installed Android WebView");
  const server = new FakeServer(3334);
  await server.start();
  try {
    await page.addInitScript(`${getElectronBridgeScript(3334)}
      (() => {
        const invoke = window.supermail.invoke;
        window.supermail.invoke = async (cmd, args = {}) => {
          if (cmd.startsWith('imap_')) await new Promise((resolve) => setTimeout(resolve, 8000));
          return invoke(cmd, args);
        };
      })();
    `);
    await page.goto("http://localhost:1420/#/mail/inbox");
    await expect(page.locator("[data-app-content]")).toBeVisible();

    // The same intent MailNotifications puts on a notification: SuiteMailPlugin.onNewIntent -> mailNotificationOpened.
    const context = JSON.stringify({ accountId: "acc-test-1", threadId: "t-from-android-notification", subject: "Lunch tomorrow?", fromAddress: "friend@example.com" });
    execFileSync(adb, ["-s", serial, "shell", "am", "start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER",
      "-n", "com.suitemail.app/.MainActivity", "--activity-single-top", "--activity-clear-top",
      "--es", "suitemail.notification.context", `'${context}'`]);

    const loading = page.getByTestId("thread-loading");
    await expect(loading).toBeVisible();
    await expect(loading).toContainText("Loading message…");
    await expect(page.getByTestId("thread-loading-subject")).toHaveText("Lunch tomorrow?");
    const shot = execFileSync(adb, ["-s", serial, "exec-out", "screencap", "-p"], { maxBuffer: 16 * 1024 * 1024 });
    fs.mkdirSync("test-results/notif-loading", { recursive: true });
    fs.writeFileSync("test-results/notif-loading/android-loading.png", shot);
    await testInfo.attach("android-loading-state", { body: shot, contentType: "image/png" });

    server.db.exec(`
      INSERT OR REPLACE INTO threads (id, account_id, subject, snippet, last_message_at, message_count, is_read, is_filtered)
      VALUES ('t-from-android-notification', 'acc-test-1', 'Lunch tomorrow?', 'Are you free at noon?', 1700000500, 1, 0, 1);
      INSERT OR REPLACE INTO messages (id, account_id, thread_id, from_address, from_name, to_addresses, subject, snippet, body_html, body_text, date, is_read, body_cached)
      VALUES ('m-from-android-notification', 'acc-test-1', 't-from-android-notification', 'friend@example.com', 'A Friend', 'user@test.com', 'Lunch tomorrow?', 'Are you free at noon?', '<p>Are you free at noon?</p>', 'Are you free at noon?', 1700000500, 0, 1);
      INSERT OR REPLACE INTO thread_labels (thread_id, account_id, label_id) VALUES ('t-from-android-notification', 'acc-test-1', 'INBOX');
    `);
    await page.evaluate(() => window.dispatchEvent(new Event("suitemail-sync-progress")));
    await expect(page.locator("[data-thread-messages]")).toContainText("friend@example.com");
  } finally {
    await server.stop();
  }
});
