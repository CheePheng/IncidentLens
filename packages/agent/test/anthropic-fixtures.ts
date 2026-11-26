import { internalToolParams } from "../src/tools.js";

export { AnthropicModelClient } from "../src/index.js";

export function internalToolsForTest() {
  return internalToolParams({ skills: ["triage-incident"], strict: true });
}
