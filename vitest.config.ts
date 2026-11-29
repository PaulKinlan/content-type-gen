import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // The shared library, local server, and CLI, on Node with real ffprobe.
        test: {
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/worker.test.ts"],
          setupFiles: ["tests/setup.ts"],
        },
      },
      {
        // src/worker.ts inside the Workers runtime, with its real Static
        // Assets binding from wrangler.jsonc.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // The runtime bundled with the test pool lags the date in
            // wrangler.jsonc; pin the newest date that runtime supports.
            miniflare: { compatibilityDate: "2026-07-30" },
          }),
        ],
        test: {
          name: "worker",
          include: ["tests/worker.test.ts"],
        },
      },
    ],
  },
});
