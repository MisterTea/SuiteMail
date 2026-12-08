import { test, expect } from "@playwright/test";
import { FakeServer } from "./fakeServer";
import { getElectronBridgeScript } from "./electronBridge";

test("Android closes an empty reply and deletes a reply cleared after auto-save", async ({ page }) => {
  const server = new FakeServer(3334);
  await server.start();
  try {
    await page.addInitScript(`${getElectronBridgeScript(3334)}
      window.CapacitorCustomPlatform = { name: "android" };
      const bridge = window.supermail;
      const invoke = bridge.invoke;
      bridge.invoke = async (command, args) => {
        if (command === "imap_append_message" && args.folder === "Drafts") {
          const count = Number(sessionStorage.getItem("draftSaves") ?? 0);
          sessionStorage.setItem("draftSaves", String(count + 1));
          return 42;
        }
        if (command === "imap_delete_messages") {
          sessionStorage.setItem("draftDelete", JSON.stringify({ folder: args.folder, uids: args.uids }));
          return;
        }
        return invoke(command, args);
      };
      Object.defineProperty(window, "supermail", {
        configurable: true, get: () => bridge, set: () => {},
      });
    `);
    await page.goto("/#/mail/inbox");
    await page.getByRole("button", { name: /Team Welcome & Onboarding Guide/ }).tap();

    const openReply = async () => {
      await page.getByRole("button", { name: "More message actions" }).tap();
      await page.getByRole("dialog", { name: "Message actions" })
        .getByRole("button", { name: "Reply all", exact: true }).tap();
    };
    const composer = page.getByRole("dialog", { name: "Reply all", exact: true });
    const close = composer.getByRole("button", { name: "Save & close" });
    await openReply();
    await close.tap();
    await expect(composer).toBeHidden();
    expect(await page.evaluate(() => sessionStorage.getItem("draftSaves"))).toBeNull();

    await openReply();
    const body = composer.getByRole("textbox", { name: "Message body" });
    await body.fill("A reply that will be cleared");
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("draftSaves"))).toBe("1");
    await body.fill("");
    await page.keyboard.press("Escape");
    await expect(composer).toBeHidden();
    expect(await page.evaluate(() => sessionStorage.getItem("draftSaves"))).toBe("1");
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem("draftDelete") ?? "null")))
      .toEqual({ folder: "Drafts", uids: [42] });
  } finally {
    await server.stop();
  }
});

test("Android reply uses the available space and inserts a formatted AI reply", async ({ page }) => {
  const server = new FakeServer(3334);
  await server.start();
  try {
    server.db.exec(`
      INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_provider', 'aicore'), ('ai_enabled', 'true');
      UPDATE messages SET body_text = NULL, body_html = '<p>Can you visit the lab on Friday?</p>' WHERE id = 'm-welcome-1';
    `);
    const reply = "```html\nThanks for inviting me.\n\n**Friday** works for me.\n```";
    await page.addInitScript(`${getElectronBridgeScript(3334)}
      window.CapacitorCustomPlatform = { name: "android" };
      const bridge = window.supermail;
      const invoke = bridge.invoke;
      bridge.invoke = async (command, args) => {
        if (command === "aicore_is_available") return { available: true };
        if (command === "aicore_generate" && args.systemPrompt.includes("Write a reply")) {
          sessionStorage.setItem("composeReplyPrompt", args.prompt);
          return ${JSON.stringify(reply)};
        }
        return invoke(command, args);
      };
      Object.defineProperty(window, "supermail", {
        configurable: true, get: () => bridge, set: () => {},
      });
    `);
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.goto("/#/mail/inbox");
    await page.getByRole("button", { name: /Team Welcome & Onboarding Guide/ }).tap();
    await page.getByTestId("android-message-actions")
      .getByRole("button", { name: "Reply all", exact: true }).tap();

    const composer = page.getByRole("dialog", { name: "Reply all", exact: true });
    const body = composer.getByRole("textbox", { name: "Message body" });
    const actions = composer.locator("[data-composer-accessories]");
    const send = actions.getByRole("button", { name: "Send", exact: true });
    await expect(body).toBeVisible();
    await expect(send).toBeEnabled();
    await expect(composer.locator("[data-composer-footer]")).toHaveCount(0);
    await expect.poll(async () => (await body.boundingBox())?.height).toBeGreaterThan(160);
    const toolbarBottom = async () => {
      const bounds = await actions.boundingBox();
      return bounds && Math.round(bounds.y + bounds.height);
    };
    await expect.poll(toolbarBottom).toBe(999);
    await page.evaluate(() => document.documentElement.style.setProperty("--safe-area-inset-bottom", "24px"));
    await expect.poll(toolbarBottom).toBe(975);
    await page.evaluate(() => document.documentElement.style.removeProperty("--safe-area-inset-bottom"));

    const toolbar = composer.getByRole("toolbar", { name: "Message formatting" });
    for (const name of ["Bold (Ctrl+B)", "Slots"]) {
      const row = toolbar.getByRole("button", { name, exact: true }).locator("..");
      await expect(row).toHaveCSS("scrollbar-width", "none");
      expect(await row.evaluate((element) => {
        element.scrollLeft = 10;
        const didScroll = element.scrollLeft > 0;
        element.scrollLeft = 0;
        return didScroll;
      })).toBe(true);
    }

    await composer.getByRole("button", { name: "Slots", exact: true }).tap();
    const slots = page.getByRole("dialog", { name: "Share Calendar Availability" });
    await slots.getByRole("button", { name: "Insert Availability" }).tap();
    await expect(body).toContainText("I am available");

    const suggestMeetingTimes = { name: "Suggest meeting times", exact: true };
    await expect(composer.getByRole("button", suggestMeetingTimes)).toHaveCount(1);
    await toolbar.getByRole("button", suggestMeetingTimes).tap();
    const meetingTimes = page.getByRole("dialog", suggestMeetingTimes);
    await meetingTimes.getByRole("button", { name: /^Add / }).nth(16).press("Enter");
    await meetingTimes.getByRole("button", { name: "Insert meeting times" }).tap();
    await expect(body).toContainText("Would any of the following times work for a meeting?");

    await composer.getByRole("button", { name: "AI", exact: true }).tap();
    const generate = composer.getByRole("button", { name: "Generate Reply" });
    await expect(generate).toBeEnabled();
    await generate.tap();
    await expect(body.locator("strong")).toHaveText(["Friday"]);
    await expect(body.locator("p")).toHaveText(["Thanks for inviting me.", "Friday works for me."]);
    expect(await page.evaluate(() => sessionStorage.getItem("composeReplyPrompt"))).toContain("Can you visit the lab on Friday?");

    await page.setViewportSize({ width: 360, height: 550 });
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect.poll(async () => {
      const sendBounds = await send.boundingBox();
      const scheduleBounds = await actions.getByRole("button", { name: "Send later", exact: true }).boundingBox();
      return sendBounds && scheduleBounds && Math.abs(sendBounds.y - scheduleBounds.y);
    }).toBeLessThanOrEqual(4);
    await expect(composer.getByRole("button", { name: "Attach", exact: true })).toBeInViewport({ ratio: 1 });
  } finally {
    await server.stop();
  }
});
