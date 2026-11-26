import { isRunRecording, type RunRecording } from "@incidentlens/agent/recording";

/**
 * Recorded investigations: real runs made through the hosted gateway and
 * committed as `src/recordings/<scenario>.<model>.json`. Each one is its own
 * chunk, loaded only when opened.
 */
const files = import.meta.glob<unknown>("../recordings/*.json", { import: "default" });

export interface RecordingRef {
  scenario: string;
  model: string;
  load(): Promise<RunRecording>;
}

const MODEL_ORDER = ["gemma-4", "mistral-small"];

export const RECORDINGS: RecordingRef[] = Object.entries(files)
  .map(([path, load]) => {
    const name = path
      .split("/")
      .pop()!
      .replace(/\.json$/, "");
    const [scenario, model = "unknown"] = name.split(".");
    return {
      scenario: scenario!,
      model,
      async load() {
        const data = await load();
        if (!isRunRecording(data)) throw new Error(`${name} is not a recording`);
        return data;
      },
    };
  })
  .sort((a, b) => MODEL_ORDER.indexOf(a.model) - MODEL_ORDER.indexOf(b.model));

export function recordingsFor(scenario: string): RecordingRef[] {
  return RECORDINGS.filter((r) => r.scenario === scenario);
}
