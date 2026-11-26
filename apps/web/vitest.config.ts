import { defineProject } from "vitest/config";

// Node-side tests of the gateway logic (meter, validation, handlers). They use
// node:sqlite in place of Durable Object SQLite and never call Workers AI.
export default defineProject({
  test: {
    name: "web",
    include: ["test/**/*.test.ts"],
    // Several tests simulate whole scenarios; CI runners are slower than dev machines.
    testTimeout: 30_000,
  },
});
