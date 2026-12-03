/**
 * Harness settings for Workers AI runs, shared by the browser and the CLI so a
 * recorded run and a live run behave the same.
 *
 * Input tokens dominate a run's cost (the whole prompt is re-sent every turn),
 * so tool results are capped smaller than for Claude and only the most recent
 * long results are re-sent in full.
 */
import type { Budgets } from "./loop.js";

export const WORKERS_AI_RUN = {
  /** Upper bound for one tool result, characters of JSON. */
  maxOutputChars: 4000,
  keepRecentToolResults: 3,
  maxOutputTokens: 1500,
  /**
   * Leaves room under the gateway reservation for the last calls' estimates. A late request can
   * still be estimated above it (141 to 145 neurons were measured once the tools close), so the
   * loop also stops before a call whose estimate would pass the reservation (`neuronReservation`):
   * the run then ends incomplete instead of failing on the gateway's refusal.
   */
  reserveMargin: 140,
  budgets(reservedNeurons: number): Partial<Budgets> {
    return {
      maxTurns: 12,
      maxToolCalls: 16,
      maxNeurons: Math.max(0, reservedNeurons - this.reserveMargin),
      neuronReservation: reservedNeurons,
      maxWallMs: 10 * 60_000,
      // On the first real run (2026-11-26) Gemma explored past the wrap-up note until the turn limit.
      finishNearLimit: true,
      // Four real runs spent a third of their turns finding the anomalies and the changes.
      prefetchOverview: true,
    };
  },
};
