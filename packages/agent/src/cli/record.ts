/**
 * Where the CLI writes a recording (`--record <file>`). The web app publishes every file in its
 * recordings folder as it is, so the mistakes that would publish the wrong thing are refused
 * here: a file named for another incident, an earlier recording replaced without being asked, a
 * run of the rule-based baseline, a run on a harness with uncommitted changes, and a run that
 * failed before it could investigate.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { InvestigationEvent, InvestigationStatus } from "../events.js";
import type { HarnessVersion, RunRecording } from "../recording.js";
import { HARNESS_PATHS } from "./harness.js";

/** The agents whose runs are recorded for the site: the ones a model drives. */
export const RECORDED_AGENTS: readonly string[] = ["workers-ai", "claude"];

/**
 * Why a run of `agent` must not be recorded, or undefined when it may. The site shows every
 * file in its recordings folder as an AI's run, so the rule-based baseline is refused unless
 * `allowBaseline` (for a test). Checked before anything is reserved or spent.
 */
export function agentRecordingProblem(agent: string, allowBaseline: boolean): string | undefined {
  if (RECORDED_AGENTS.includes(agent) || allowBaseline) return undefined;
  return `--record: --agent ${agent} is not an AI run, and the site publishes every recording in its folder as one. Use --agent workers-ai (or claude). To record it anyway, for a test, pass --allow-baseline.`;
}

/**
 * Why a run on this harness must not be recorded, or undefined when it may. A recording names
 * the commit it was made on; with uncommitted changes under the harness paths, or no commit git
 * can read, it cannot say what ran, and recording it would spend a run on something the
 * publishing rules keep off the site. Refused unless `allowDirty` (for a test). Checked before
 * anything is reserved or spent.
 */
export function harnessRecordingProblem(
  harness: HarnessVersion | undefined,
  allowDirty: boolean,
): string | undefined {
  if (allowDirty) return undefined;
  if (!harness) {
    return "--record: git could not say which commit this is, so the recording could not name the harness that made it. Record from a git checkout, or pass --allow-dirty-harness to record anyway, for a test.";
  }
  if (harness.dirty) {
    return `--record: uncommitted changes under ${HARNESS_PATHS.join(", ")} (on commit ${harness.commit.slice(0, 7)}). Commit them first, so the recording names the harness that made it. To record anyway, for a test, pass --allow-dirty-harness.`;
  }
  return undefined;
}

/**
 * Why `--record <file>` cannot be used for this scenario, or undefined when it can. Checked
 * before the run starts, so nothing is spent on a run that could not be saved.
 */
export function recordPathProblem(
  file: string,
  scenario: string,
  force: boolean,
): string | undefined {
  if (!basename(file).startsWith(`${scenario}.`)) {
    return `--record ${file}: the file name must start with "${scenario}." (for example ${scenario}.gemma-4.json). The site reads the incident from the file name, so this run would be shown under another one.`;
  }
  if (!force && existsSync(file)) {
    return `--record ${file} already exists. Move the earlier recording away first, or pass --force to replace it.`;
  }
  return undefined;
}

export interface SavedRecording {
  /** The file the recording was written to. */
  file: string;
  /** True when that is the file `--record` named. */
  published: boolean;
  /** Why it was written somewhere else. */
  reason?: string;
}

/**
 * Writes the recording to the file `--record` named, with two exceptions that keep it beside the
 * run's result file instead (`<result file>.recording.json`), so the run is never lost:
 *
 * - The run ended as "failed": a model call could not be made (allowance used up, timeouts,
 *   network, a refused request). That is an infrastructure failure, not a result of the
 *   investigation, and it must not be published as one.
 * - The file exists and `force` is false, or it cannot be written.
 */
export async function saveRecording(opts: {
  recording: RunRecording;
  /** The `--record` path. */
  file: string;
  force: boolean;
  /** The run's result file (`*.json`). */
  resultFile: string;
}): Promise<SavedRecording> {
  const text = `${JSON.stringify(opts.recording)}\n`;
  const keepAside = async (reason: string): Promise<SavedRecording> => {
    const file = `${opts.resultFile.replace(/\.json$/i, "")}.recording.json`;
    await writeFile(file, text);
    return { file, published: false, reason };
  };

  const { status, reason } = opts.recording.result;
  if (status === "failed") {
    return keepAside(
      `The run failed (${reason}). That is an infrastructure failure, not a result, so nothing was written to ${opts.file}. Run the scenario again.`,
    );
  }
  const unwritable = (err: unknown) =>
    keepAside(
      `${opts.file} could not be written (${err instanceof Error ? err.message : String(err)}).`,
    );
  try {
    await mkdir(dirname(opts.file), { recursive: true });
  } catch (err) {
    return unwritable(err);
  }
  try {
    // "wx" refuses a file that exists, including one that appeared while the run was in progress.
    await writeFile(opts.file, text, { flag: opts.force ? "w" : "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return unwritable(err);
    return keepAside(
      `${opts.file} already exists and --force was not given, so it was not replaced.`,
    );
  }
  return { file: opts.file, published: true };
}

/**
 * The command's exit code. 1 when the run ended as "failed": it could not make a model call, so
 * it did not investigate, and a script that records several incidents must not carry on as if it
 * had. 1 as well when the recording is not where `--record` said. A run that ended without a
 * report is a result, like one with a report: 0.
 */
export function exitCodeFor(status: InvestigationStatus, saved?: SavedRecording): 0 | 1 {
  return status === "failed" || saved?.published === false ? 1 : 0;
}

/**
 * A line for a run that ended without a report after the gateway gave up on a model call: the
 * neurons estimated for that call count against the run's budget, so the timeout, not the
 * model, may be why the run stopped. Said even with --quiet, which hides the retries, so the
 * person recording can tell such a run from one the model ran out of turns on.
 */
export function timeoutNotice(
  status: InvestigationStatus,
  events: readonly InvestigationEvent[],
): string | undefined {
  if (status !== "incomplete") return undefined;
  const timeouts = events.filter(
    (e): e is Extract<InvestigationEvent, { type: "model_retry" }> =>
      e.type === "model_retry" && e.reason === "timeout",
  );
  if (timeouts.length === 0) return undefined;
  const neurons = Math.round(timeouts.reduce((n, e) => n + (e.neurons ?? 0), 0));
  const calls = timeouts.length === 1 ? "a model call" : `${timeouts.length} model calls`;
  return `The run ended without a report after ${calls} timed out at the gateway. The ${neurons} neurons estimated for ${timeouts.length === 1 ? "it" : "them"} count against the run's budget, so the timeout, not the model, may be why it stopped.`;
}
