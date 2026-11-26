import { defineConfig } from "vitest/config";

// Root config runs the Node-side test projects. The Worker app has its own
// config that runs inside workerd via @cloudflare/vitest-plugin.
export default defineConfig({
  test: {
    projects: ["packages/*", "apps/web"],
  },
});
