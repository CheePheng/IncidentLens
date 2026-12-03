/**
 * Which harness a CLI run was made with, read from git. Node only: the recording format takes
 * the answer as data (`toRecording({ harness })`), because the rest of the package also runs
 * where there is no git to ask.
 */
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessVersion } from "../recording.js";

/**
 * What a run executes: the loop, prompts and model clients, the MCP tools with the bundled
 * skills, the telemetry analysis, the simulator with its scenario catalog, and the pinned
 * dependency versions. A change under one of these can change what a run does; a change
 * elsewhere (the web app, the scoring in packages/evals with its judge of remediation steps,
 * the docs, a new recording) cannot. One exception sits on these paths without changing what a
 * run does: each scenario's answer key (`groundTruth` in packages/scenarios/src/catalog) lives
 * beside the scenario it scores, so editing one marks the harness changed. TASKS.md says what
 * to do when a key turns out wrong after recording.
 */
export const HARNESS_PATHS: readonly string[] = [
  "packages/agent/src",
  "packages/mcp-server/src",
  "packages/telemetry/src",
  "packages/scenarios/src",
  "package-lock.json",
];

/** Runs git with these arguments and returns what it printed; throws when git fails. */
export type GitRunner = (args: string[]) => string;

/**
 * git in the repository this file belongs to, whatever the working directory is. It only reads:
 * without optional locks, `git status` does not even refresh the index.
 */
const repositoryGit: GitRunner = (args) =>
  execFileSync("git", args, {
    cwd: dirname(fileURLToPath(import.meta.url)),
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });

/**
 * The commit that is checked out, and whether the harness paths have uncommitted changes
 * (edited, staged or new files). Undefined when git cannot say, for example in a copy of the
 * source without its repository.
 */
export function readHarnessVersion(git: GitRunner = repositoryGit): HarnessVersion | undefined {
  try {
    const commit = git(["rev-parse", "HEAD"]).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return undefined;
    // ":(top)" makes each path start at the repository root, wherever git was started.
    const changed = git(["status", "--porcelain", "--", ...HARNESS_PATHS.map((p) => `:(top)${p}`)]);
    return { commit, dirty: changed.trim() !== "" };
  } catch {
    return undefined;
  }
}
