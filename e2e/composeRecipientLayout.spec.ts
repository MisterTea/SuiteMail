import { test, expect } from "@playwright/test";
import { FakeServer } from "./fakeServer";
import { getElectronBridgeScript } from "./electronBridge";

const server = new FakeServer(3334);

test.beforeAll(() => server.start());
test.afterAll(() => server.stop());

test("long recipient chips leave room for the compose controls on Android", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(`${getElectronBridgeScript(3334)}
    window.CapacitorCustomPlatform = { name: "android" };
    const fixtureBridge = window.supermail;
    Object.defineProperty(window, "supermail", {
      configurable: true, get: () => fixtureBridge, set: () => {},
    });
  `);
  await page.goto("/#/mail/inbox");
  await page.locator("button[data-android-compose]").tap();

  const to = page.getByRole("textbox", { name: "To", exact: true });
  const addresses = ["first.recipient@workplace.example", "second.recipient@workplace.example"];
  for (const address of addresses) {
    await to.fill(address);
    await to.press("Enter");
  }
  await page.getByRole("textbox", { name: "Subject" }).focus();

  const ccBcc = page.getByRole("button", { name: "Cc / Bcc", exact: true });
  const controls = (await ccBcc.boundingBox())!;
  const chips = await Promise.all(addresses.map(async (address) => {
    const chip = page.getByText(address, { exact: true }).locator("..");
    return (await chip.boundingBox())!;
  }));
  for (const chip of chips) {
    expect(chip.x + chip.width).toBeLessThanOrEqual(controls.x);
  }
  expect(chips[1]!.y).toBeGreaterThanOrEqual(chips[0]!.y + chips[0]!.height);

  await ccBcc.tap();
  await expect(page.getByRole("textbox", { name: "Cc", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Bcc", exact: true })).toBeVisible();
});
