import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "mcp-server",
    include: ["test/**/*.test.ts"],
    // Several tests simulate whole scenarios; CI runners are slower than dev machines.
    testTimeout: 30_000,
  },
});
