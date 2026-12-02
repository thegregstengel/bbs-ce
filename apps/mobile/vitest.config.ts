import { defineConfig } from "vitest/config";

// globals: the pre-existing versionCheck.test.ts is written jest-style
// (ambient describe/it/expect). tsconfig excludes __tests__, so typecheck
// stays clean; vitest transpiles the tests itself.
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["**/__tests__/**/*.test.ts"],
    exclude: ["node_modules/**"],
  },
});
