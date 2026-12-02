import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.js";

// The unit tests run in plain Node (the code under test takes its browser
// pieces as parameters or reads them from globals the tests stub).
// `test/bundles.test.ts` runs two real `vite build`s, hence the long timeout.
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: "node",
      include: ["src/**/__tests__/**/*.test.ts", "test/**/*.test.ts"],
      testTimeout: 120_000,
      hookTimeout: 180_000,
    },
  }),
);
