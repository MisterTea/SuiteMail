import { test, expect } from "@playwright/test";
import { FakeServer } from "./fakeServer";
import { getElectronBridgeScript } from "./electronBridge";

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
    await page.getByRole("button", { name: "More message actions" }).tap();
    await page.getByRole("dialog", { name: "Message actions" })
      .getByRole("button", { name: "Reply all", exact: true }).tap();

    const composer = page.getByRole("dialog", { name: "Reply all", exact: true });
    const body = composer.getByRole("textbox", { name: "Message body" });
    const footer = composer.locator("[data-composer-footer]");
    await expect(body).toBeVisible();
    await expect.poll(async () => (await body.boundingBox())?.height).toBeGreaterThan(160);
    await expect.poll(async () => {
      const bounds = await footer.boundingBox();
      return bounds && Math.round(bounds.y + bounds.height);
    }).toBe(999);

    await composer.getByRole("button", { name: "Slots", exact: true }).tap();
    const slots = page.getByRole("dialog", { name: "Share Calendar Availability" });
    await slots.getByRole("button", { name: "Insert Availability" }).tap();
    await expect(body).toContainText("I am available");

    const suggestMeetingTimes = { name: "Suggest meeting times", exact: true };
    await expect(composer.getByRole("button", suggestMeetingTimes)).toHaveCount(1);
    await composer.getByRole("toolbar", { name: "Message formatting" })
      .getByRole("button", suggestMeetingTimes).tap();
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

    await page.setViewportSize({ width: 390, height: 550 });
    await expect(footer.getByRole("button", { name: "Send", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(composer.getByRole("button", { name: "Attach", exact: true })).toBeInViewport({ ratio: 1 });
  } finally {
    await server.stop();
  }
});
