import { defineConfig } from "vitest/config";
import base from "./vitest.config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["scripts/macos-afm.live.test.ts"],
    hookTimeout: 60_000,
    testTimeout: 360_000,
  },
});
