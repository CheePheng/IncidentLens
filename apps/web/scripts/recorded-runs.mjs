/**
 * What the smoke test may expect of the pages, worked out from the recordings in
 * `src/recordings` and from nothing else. There may be none, some, or one for every
 * incident, and a recorded run may have ended without a report: every recorded run is
 * published as it is, so none of that can be written into the test.
 *
 * No browser in here, so the unit tests can check it (test/preflight-fixes.test.ts).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A file of the recordings folder: a recording with the status its run ended with, or a
 * file the app would refuse, with the reason.
 *
 * @typedef {{ file: string, scenario: string, model: string, status?: string, problem?: string }} RecordingFile
 * @typedef {{ file: string, scenario: string, model: string, status: string }} Recorded
 */

/**
 * The words the pages use for how a run ended (`statusLabel` in src/components/Timeline.tsx).
 *
 * @type {Record<string, string>}
 */
export const OUTCOME_LABEL = {
  completed: "Report accepted",
  incomplete: "Stopped without a report",
  failed: "The run failed",
};

/**
 * What the About table writes in the "Solved" cell of a run that ended without a report,
 * where a scored report gets a mark (src/pages/About.tsx).
 *
 * @type {Record<string, string>}
 */
export const NOT_SCORED_LABEL = {
  incomplete: "No report",
  failed: "Run failed",
};

/** The order of src/lib/recordings.ts: an incident's page replays its first recording. */
const MODEL_ORDER = ["gemma-4", "mistral-small"];

/**
 * The field a page reads that this recording lacks, if any: `missingField` in
 * src/lib/recordings.ts, check for check.
 *
 * @param {any} data
 * @returns {string | null}
 */
function missingField(data) {
  const { result } = data;
  if (!result || typeof result.status !== "string") return "result.status";
  if (!Array.isArray(result.findings)) return "result.findings";
  if (result.status === "completed" && (typeof result.report !== "object" || !result.report))
    return "result.report";
  if (typeof data.agent?.label !== "string") return "agent.label";
  if (typeof data.recordedAt !== "string" || Number.isNaN(Date.parse(data.recordedAt)))
    return "recordedAt";
  if (typeof data.brief !== "object" || !data.brief) return "brief";
  return null;
}

/**
 * Why the app would refuse this content as a recording of `scenario`, in the words of
 * src/lib/recordings.ts (`isRunRecording`, then the checks of `recordingRefs`). Null when the
 * app would load it. A unit test holds this and the app's loader together.
 *
 * @param {any} data the parsed file
 * @param {string} scenario the incident the file's name says it is a run of
 * @returns {string | null}
 */
export function refusal(data, scenario) {
  if (
    data?.format !== "incidentlens.run/v1" ||
    typeof data.scenario !== "string" ||
    !Array.isArray(data.events) ||
    typeof data.result !== "object"
  ) {
    return "not a recording";
  }
  if (data.scenario !== scenario) return `a recording of another incident (${data.scenario})`;
  const missing = missingField(data);
  return missing ? `not a complete recording (no ${missing})` : null;
}

/**
 * Reads `<scenario>.<model>.json` files the way the app does. A file the app would refuse
 * (not a recording, a run of another incident than its name says, or one without a field the
 * pages read) comes back with a `problem` instead of a status. A folder that does not exist
 * holds no recordings.
 *
 * @param {string} dir
 * @returns {RecordingFile[]}
 */
export function readRecordings(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const [scenario = "", model = "unknown"] = file.replace(/\.json$/, "").split(".");
      const entry = { file, scenario, model };
      let data;
      try {
        data = JSON.parse(readFileSync(join(dir, file), "utf8"));
      } catch (err) {
        return {
          ...entry,
          problem: `not valid JSON (${err instanceof Error ? err.message : err})`,
        };
      }
      const problem = refusal(data, scenario);
      return problem ? { ...entry, problem } : { ...entry, status: data.result.status };
    });
}

/**
 * `replayed`: for each incident with a recording, the one its page replays.
 * `outcomes`: how many runs of the About table ended each way, in the words of
 * `OUTCOME_LABEL` (the table lists every recording, not only the replayed ones).
 * `problems`: the files that are not recordings.
 *
 * @param {RecordingFile[]} recordings
 * @returns {{ replayed: Map<string, Recorded>, outcomes: Record<string, number>, problems: string[] }}
 */
export function expectations(recordings) {
  const problems = recordings.filter((r) => r.problem).map((r) => `${r.file} is ${r.problem}`);
  const ordered = /** @type {Recorded[]} */ (
    recordings.filter((r) => !r.problem && typeof r.status === "string")
  ).sort((a, b) => MODEL_ORDER.indexOf(a.model) - MODEL_ORDER.indexOf(b.model));
  /** @type {Map<string, Recorded>} */
  const replayed = new Map();
  /** @type {Record<string, number>} */
  const outcomes = {};
  for (const r of ordered) {
    if (!replayed.has(r.scenario)) replayed.set(r.scenario, r);
    const label = outcomeLabel(r.status);
    outcomes[label] = (outcomes[label] ?? 0) + 1;
  }
  return { replayed, outcomes, problems };
}

/** @param {string} status */
export function outcomeLabel(status) {
  return Object.hasOwn(OUTCOME_LABEL, status) ? OUTCOME_LABEL[status] : status;
}

/**
 * What an incident page shows beside a run that has ended (src/components/Report.tsx): the
 * heading of its report, or the start of the sentence that says there is no report to
 * compare with the planted cause.
 *
 * @param {string} status
 */
export function answerWords(status) {
  return status === "completed" ? "The cause it found" : "There's no report to compare";
}

/**
 * How each run in the About table ended, read from the table's cells. A body row with a cell
 * for every column is a run; a shorter row is the note under the run above it. The "Solved"
 * cell of a run holds a mark when its report was scored (the mark reads "yes" or "no" to a
 * screen reader) and the words of `NOT_SCORED_LABEL` when the run ended without a report.
 *
 * @param {string[]} headers the text of each column heading
 * @param {string[][]} rows the text content of each cell, for every body row
 * @returns {string[] | string} one `OUTCOME_LABEL` per run (a cell that says something else
 *   comes back as it is), or a sentence when the table cannot be read
 */
export function aboutOutcomes(headers, rows) {
  const solved = headers.findIndex((h) => h.trim() === "Solved");
  if (solved < 0) return "the table of recorded runs has no 'Solved' column";
  return rows
    .filter((cells) => cells.length === headers.length)
    .map((cells) => {
      const text = (cells[solved] ?? "").trim();
      if (text === "yes" || text === "no") return outcomeLabel("completed");
      const status = Object.keys(NOT_SCORED_LABEL).find((s) => NOT_SCORED_LABEL[s] === text);
      return status ? outcomeLabel(status) : text;
    });
}

/**
 * Where the outcomes the About table shows differ from the ones the recordings call for, as
 * a sentence; null when they agree.
 *
 * @param {string[]} shown the outcome of each run in the table (`aboutOutcomes`)
 * @param {Record<string, number>} expected
 */
export function outcomeMismatch(shown, expected) {
  /** @type {Record<string, number>} */
  const found = {};
  for (const label of shown) found[label] = (found[label] ?? 0) + 1;
  /** @param {Record<string, number>} counts */
  const describe = (counts) =>
    Object.keys(counts)
      .sort()
      .map((label) => `${counts[label]} x '${label}'`)
      .join(", ") || "no runs";
  return describe(found) === describe(expected)
    ? null
    : `the table shows ${describe(found)}; the recordings call for ${describe(expected)}`;
}
