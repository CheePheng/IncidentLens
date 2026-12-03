import type { InvestigationEvent } from "@incidentlens/agent";
import { useEffect, useState } from "react";

/** How long each kind of event stays on screen before the next one appears (at 1×). */
const PACE: Partial<Record<InvestigationEvent["type"], number>> = {
  turn_started: 350,
  model_retry: 900,
  assistant_text: 1100,
  thinking: 700,
  tool_call: 500,
  tool_result: 700,
  skill_loaded: 450,
  plan_updated: 700,
  finding_recorded: 700,
  report_rejected: 900,
  report_submitted: 900,
  finished: 300,
};

/**
 * Reveals a finished run's events one at a time, so a recording reads like the
 * investigation it was. Nothing is generated: it only paces real events.
 */
export function useReplay(all: readonly InvestigationEvent[] | null) {
  const [shown, setShown] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [source, setSource] = useState(all);
  if (source !== all) {
    setSource(all);
    setShown(0);
    setPlaying(true);
  }

  useEffect(() => {
    if (!all || !playing || shown >= all.length) return;
    const delay = (PACE[all[shown]!.type] ?? 0) / speed;
    if (delay === 0) {
      setShown((s) => s + 1);
      return;
    }
    const t = setTimeout(() => setShown((s) => s + 1), delay);
    return () => clearTimeout(t);
  }, [all, playing, shown, speed]);

  const total = all?.length ?? 0;
  return {
    events: all ? all.slice(0, shown) : [],
    done: total > 0 && shown >= total,
    progress: total ? shown / total : 0,
    playing,
    speed,
    setSpeed,
    toggle: () => setPlaying((p) => !p),
    skip: () => setShown(total),
    restart: () => {
      setShown(0);
      setPlaying(true);
    },
  };
}
