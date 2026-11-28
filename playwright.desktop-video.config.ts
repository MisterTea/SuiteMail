import { defineConfig, devices } from "@playwright/test";
import path from "path";

// Desktop/web storyboard recordings (landscape, mouse + keyboard).
// Used by `npm run record:storyboards -- --desktop`.
const slowMo = process.env.SLOW_MO ? parseInt(process.env.SLOW_MO, 10) : 350;
const videoWidth = process.env.VIDEO_WIDTH ? parseInt(process.env.VIDEO_WIDTH, 10) : 1440;
const videoHeight = process.env.VIDEO_HEIGHT ? parseInt(process.env.VIDEO_HEIGHT, 10) : 900;
const port = process.env.SUITEMAIL_DEV_PORT ? parseInt(process.env.SUITEMAIL_DEV_PORT, 10) : 1420;
process.env.SUITEMAIL_BASE_URL = `http://localhost:${port}`;
process.env.SUITEMAIL_DESKTOP = "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/top20EmailWorkflows.spec.ts",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [
    ["list"],
    [path.resolve("./e2e/videoReporter.ts"), { outputFile: path.resolve("./test-results/video-manifest.json") }],
  ],
  use: {
    baseURL: process.env.SUITEMAIL_BASE_URL,
    viewport: { width: videoWidth, height: videoHeight },
    video: { mode: "on", size: { width: videoWidth, height: videoHeight } },
    launchOptions: slowMo > 0 ? { slowMo } : undefined,
  },
  webServer: {
    command: `npx vite --port ${port}`,
    url: `http://localhost:${port}`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
  projects: [
    {
      name: "chromium-desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: videoWidth, height: videoHeight }, deviceScaleFactor: 1 },
    },
  ],
});
