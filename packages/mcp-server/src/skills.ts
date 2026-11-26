/**
 * Investigation skills served over the MCP skills extension. The extension is
 * marked experimental in the SDK, so all use of it stays in this module.
 *
 * Skill sources live in `skills/<name>/SKILL.md` at the repository root and are
 * bundled into `skills/bundled.ts` (Workers have no filesystem) by
 * `npm run skills:bundle`. A test keeps the bundle in sync.
 */
import {
  memorySkillFiles,
  SkillCatalog,
  type SkillCatalogOptions,
} from "@modelcontextprotocol/server/ext/skills";
import { BUNDLED_SKILL_FILES } from "./skills/bundled.js";

export const SKILL_PREFIX = "incidentlens";

/** Loads the bundled skills into a catalog that can be attached to any number of servers. */
export function loadBundledSkills(
  options: Omit<SkillCatalogOptions, "prefix"> = {},
): Promise<SkillCatalog> {
  return loadSkills(BUNDLED_SKILL_FILES, options);
}

/** Loads skills from `{ "<skill>/SKILL.md": content, ... }`. */
export function loadSkills(
  files: Record<string, string>,
  options: Omit<SkillCatalogOptions, "prefix"> = {},
): Promise<SkillCatalog> {
  return SkillCatalog.load(memorySkillFiles(files), { prefix: SKILL_PREFIX, ...options });
}

export { BUNDLED_SKILL_FILES };
