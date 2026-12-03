import { isRunRecording, type RunRecording } from "@incidentlens/agent/recording";

/**
 * Recorded investigations: real runs made through the hosted gateway and
 * committed as `src/recordings/<scenario>.<model>.json`. Each one is its own
 * chunk, loaded only when opened.
 */
export interface RecordingRef {
  /** The file's name without ".json": `<scenario>.<model>`. */
  name: string;
  scenario: string;
  model: string;
  load(): Promise<RunRecording>;
}

const MODEL_ORDER = ["gemma-4", "mistral-small"];

/**
 * The field a page reads that this file lacks, if any (such a file is reported, never
 * rendered). scripts/recorded-runs.mjs makes the same checks for the smoke test, and a unit
 * test holds the two together.
 */
function missingField(r: RunRecording): string | null {
  const result = r.result as Partial<RunRecording["result"]> | null;
  if (!result || typeof result.status !== "string") return "result.status";
  if (!Array.isArray(result.findings)) return "result.findings";
  // A run that ended with an accepted report carries that report.
  if (result.status === "completed" && (typeof result.report !== "object" || !result.report))
    return "result.report";
  if (typeof r.agent?.label !== "string") return "agent.label";
  if (typeof r.recordedAt !== "string" || Number.isNaN(Date.parse(r.recordedAt)))
    return "recordedAt";
  if (typeof r.brief !== "object" || !r.brief) return "brief";
  return null;
}

/**
 * One reference per file of a glob over the recordings folder (a parameter so tests can
 * pass their own files). `load` rejects for a file that is not a recording of the incident
 * its name says, so a stray JSON in the folder is reported instead of being replayed.
 */
export function recordingRefs(files: Record<string, () => Promise<unknown>>): RecordingRef[] {
  return Object.entries(files)
    .map(([path, load]) => {
      const name = path
        .split("/")
        .pop()!
        .replace(/\.json$/, "");
      const [scenario, model = "unknown"] = name.split(".");
      return {
        name,
        scenario: scenario!,
        model,
        async load() {
          const data = await load();
          if (!isRunRecording(data)) throw new Error(`${name} is not a recording`);
          if (data.scenario !== scenario)
            throw new Error(`${name} is a recording of another incident (${data.scenario})`);
          const missing = missingField(data);
          if (missing) throw new Error(`${name} is not a complete recording (no ${missing})`);
          return data;
        },
      };
    })
    .sort((a, b) => MODEL_ORDER.indexOf(a.model) - MODEL_ORDER.indexOf(b.model));
}

export const RECORDINGS: RecordingRef[] = recordingRefs(
  import.meta.glob<unknown>("../recordings/*.json", { import: "default" }),
);

export function recordingsFor(scenario: string): RecordingRef[] {
  return RECORDINGS.filter((r) => r.scenario === scenario);
}

/**
 * The harness a recording was made with, for a reader: the commit's first seven characters,
 * marked when the harness had uncommitted changes (the commit alone does not say what ran) or
 * when the recording does not say (recordings made before 2026-12-01, and runs made in the
 * browser, have no such field).
 */
export function harnessVersion(r: RunRecording): {
  text: string;
  /** True when the commit does not tell exactly which harness made the run. */
  marked: boolean;
  /** One sentence that says what the text means. */
  title: string;
} {
  const commit = r.harness?.commit;
  if (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/i.test(commit)) {
    return {
      text: "not recorded",
      marked: true,
      title: "This recording does not say which version of the harness made it.",
    };
  }
  const short = commit.slice(0, 7);
  return r.harness?.dirty
    ? {
        text: `${short}, uncommitted changes`,
        marked: true,
        title: `Made with harness commit ${short} plus changes that were not committed, so the commit alone does not say what ran.`,
      }
    : { text: short, marked: false, title: `Made with harness commit ${short}.` };
}

export interface LoadedRecordings {
  loaded: { ref: RecordingRef; recording: RunRecording }[];
  /** Files that would not load or are not recordings. They never hide the ones that loaded. */
  failed: { ref: RecordingRef; message: string }[];
}

/** Loads every recording. One that fails is listed in `failed`; the rest still load. Never rejects. */
export async function loadRecordings(
  refs: readonly RecordingRef[] = RECORDINGS,
): Promise<LoadedRecordings> {
  const settled = await Promise.allSettled(refs.map(async (ref) => ref.load()));
  const out: LoadedRecordings = { loaded: [], failed: [] };
  settled.forEach((s, i) => {
    const ref = refs[i]!;
    if (s.status === "fulfilled") out.loaded.push({ ref, recording: s.value });
    else {
      const message = s.reason instanceof Error ? s.reason.message : String(s.reason);
      out.failed.push({ ref, message });
    }
  });
  return out;
}
