/** Regenerates src/skills/bundled.ts from the repository's skills/ directory. */
import { writeFile } from "node:fs/promises";
import { BUNDLE_PATH, readSkillFiles, renderBundle } from "./skills-bundle.js";

const files = await readSkillFiles();
await writeFile(BUNDLE_PATH, renderBundle(files), "utf8");
process.stderr.write(`Bundled ${Object.keys(files).length} skill files into ${BUNDLE_PATH}\n`);
