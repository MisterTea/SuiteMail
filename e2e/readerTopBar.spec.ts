import { test, expect } from "@playwright/test";
import { FakeServer } from "./fakeServer";
import { getElectronBridgeScript } from "./electronBridge";

test("phone reader actions can move between the top bar and More and survive reload", async ({ page }) => {
  const server = new FakeServer(3334);
  await server.start();
  try {
    server.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_provider', 'aicore')").run();
    const generatedRule = {
      name: "Archive onboarding guides",
      criteria: { subject: "Onboarding Guide" },
      actions: { archive: true },
    };
    const toolCall = JSON.stringify({ tool: "suggest_filter", parameters: generatedRule });
    await page.addInitScript(`${getElectronBridgeScript(3334)}
      window.CapacitorCustomPlatform = { name: "android" };
      const bridge = window.supermail;
      const invoke = bridge.invoke;
      bridge.invoke = (command, args) => {
        if (command === "aicore_generate" && args.systemPrompt.includes("Design an email filter")) {
          return Promise.resolve(${JSON.stringify(toolCall)});
        }
        return invoke(command, args);
      };
      Object.defineProperty(window, "supermail", {
        configurable: true, get: () => bridge, set: () => {},
      });
    `);
    await page.setViewportSize({ width: 360, height: 800 });

    const thread = page.getByRole("button", { name: /Team Welcome & Onboarding Guide/ });
    const bar = page.getByTestId("android-message-actions");
    const more = bar.getByRole("button", { name: "More message actions" });
    const menu = page.getByRole("dialog", { name: "Message actions" });
    const defaultOrder = ["Back", "Archive", "Reply all", "Forward", "Star", "Reply", "More"];

    await page.goto("/#/mail/inbox");
    await expect(thread).toBeVisible();
    await page.getByRole("button", { name: "Open folders menu" }).tap();
    const folderDrawer = page.locator("aside").filter({ hasText: "Mail folders" });
    const folder = folderDrawer.getByRole("navigation").getByRole("button", { name: /^Starred/ }).first();
    await expect(folder).toBeVisible();
    expect((await folder.boundingBox())?.height).toBe(40);
    await folderDrawer.getByRole("button", { name: "Close folders" }).tap();
    await thread.tap();
    await expect(bar.getByRole("button")).toHaveText(defaultOrder);
    for (const button of await bar.getByRole("button").all()) {
      const box = await button.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(48);
      expect(box?.height).toBeGreaterThanOrEqual(48);
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await more.tap();
    await expect(menu.getByRole("button", { name: "Trash", exact: true })).toBeVisible();
    await expect(menu.getByRole("button", { name: /^(Reply|Reply all|Forward)$/ })).toHaveCount(0);

    const filterAction = menu.getByRole("button", { name: "Filter emails like this", exact: true });
    expect((await filterAction.boundingBox())?.height).toBe(40);
    await filterAction.tap();
    const filter = page.getByRole("dialog", { name: "Filter emails like this", exact: true });
    await expect(filter.getByText("Team Welcome & Onboarding Guide", { exact: true })).toBeVisible();
    await filter.getByLabel("What should happen to mail like this?").fill("Archive these messages");
    await filter.getByRole("button", { name: "Generate Filter" }).tap();
    const review = page.getByRole("dialog", { name: "Review Filter & Affected Emails" });
    await expect(review.getByLabel("Rule Name")).toHaveValue(generatedRule.name);
    const applyToExisting = review.getByRole("checkbox");
    await expect(applyToExisting).not.toBeChecked();
    const matchingEmail = review.getByText("Team Welcome & Onboarding Guide", { exact: true });
    await expect(matchingEmail).toBeVisible();
    expect((await applyToExisting.boundingBox())!.y).toBeLessThan((await matchingEmail.boundingBox())!.y);
    expect(server.db.prepare("SELECT id FROM filter_rules WHERE name = ?").get(generatedRule.name)).toBeUndefined();
    await review.getByRole("button", { name: "Create filter", exact: true }).tap();
    await expect(review).toBeHidden();
    expect(server.db.prepare("SELECT criteria_json, actions_json FROM filter_rules WHERE name = ?").get(generatedRule.name))
      .toEqual({ criteria_json: JSON.stringify(generatedRule.criteria), actions_json: JSON.stringify(generatedRule.actions) });

    await page.goto("/#/settings/general");
    const sidebar = page.locator("details").filter({ has: page.locator("summary", { hasText: /^Sidebar$/ }) });
    const starred = sidebar.getByRole("switch", { name: "Starred visibility" });
    await expect(starred).toBeHidden();
    await sidebar.locator("summary").tap();
    await starred.tap();
    await expect(starred).toHaveAttribute("aria-checked", "false");
    await sidebar.getByRole("button", { name: "Move Starred up" }).tap();
    await expect(sidebar.getByRole("switch").first()).toHaveAccessibleName("Starred visibility");

    await page.getByRole("navigation", { name: "Settings categories" }).getByRole("button", { name: "Compose", exact: true }).tap();
    const tray = page.locator("details").filter({ has: page.locator("summary", { hasText: /^Top bar$/ }) });
    const actions = tray.getByRole("list", { name: "Message action order" });
    await expect(actions).toBeHidden();
    await tray.locator("summary").tap();
    await expect(tray.getByRole("heading", { name: "In the More menu" })).toBeVisible();
    await expect(actions.getByText("Back", { exact: true })).toHaveCount(0);
    await actions.getByRole("button", { name: "Move Forward up" }).tap();
    await actions.getByRole("button", { name: "Move Trash to the top bar" }).tap();

    const customOrder = ["Back", "Archive", "Forward", "Reply all", "Star", "Trash", "More"];
    await page.getByRole("button", { name: "Back to Inbox" }).tap();
    await thread.tap();
    await expect(bar.getByRole("button")).toHaveText(customOrder);
    await page.reload();
    await expect(bar.getByRole("button")).toHaveText(customOrder);
    await more.tap();
    await expect(menu.getByRole("button", { name: "Trash", exact: true })).toHaveCount(0);
    await menu.getByRole("button", { name: "Reply", exact: true }).tap();
    const reply = page.getByRole("dialog", { name: "Reply", exact: true });
    await expect(reply).toBeVisible();
    await reply.getByRole("button", { name: "Save & close" }).tap();
    await expect(reply).toBeHidden();

    await page.goto("/#/settings/compose");
    await tray.locator("summary").tap();
    await tray.getByRole("button", { name: "Reset to defaults" }).tap();
    await page.getByRole("button", { name: "Back to Inbox" }).tap();
    await thread.tap();
    await expect(bar.getByRole("button")).toHaveText(defaultOrder);
  } finally {
    await server.stop();
  }
});
