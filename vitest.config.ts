import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside workerd, the Workers runtime, not under Node: WebSocket
// hibernation, attachments and auto-responses only exist there.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { RELAY_TOKEN: "test-relay-token-0123456789abcdefghijkl" },
      },
    }),
  ],
});
