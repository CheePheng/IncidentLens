import { defineProject } from "vitest/config";

export default defineProject({
  test: { name: "evals", include: ["test/**/*.test.ts"] },
});
