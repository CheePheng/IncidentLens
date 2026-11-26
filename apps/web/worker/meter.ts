import { DurableObject } from "cloudflare:workers";
import { type MeterConfig, MeterStore, type SqlLike } from "./meter-store.js";

/** Reads the meter settings from the Worker's vars. */
export function meterConfig(env: Env): MeterConfig {
  const n = (v: string | undefined, fallback: number) => {
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 ? x : fallback;
  };
  return {
    dailyCap: n(env.DAILY_NEURON_CAP, 2000),
    runReserve: n(env.RUN_RESERVE_NEURONS, 800),
    recorderRunReserve: n(env.RECORDER_RUN_RESERVE_NEURONS, 900),
    visitorRunsPerDay: n(env.VISITOR_RUNS_PER_DAY, 1),
    runTtlMs: n(env.RUN_TTL_MINUTES, 20) * 60_000,
    liveRuns: String(env.LIVE_RUNS) !== "off",
  };
}

/**
 * One instance holds the whole app's neuron accounting (a single writer keeps
 * the daily cap exact). The work per request is a few SQLite statements.
 */
export class Meter extends DurableObject<Env> {
  private readonly store: MeterStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new MeterStore(ctx.storage.sql as unknown as SqlLike);
  }

  async status(network: string) {
    const now = Date.now();
    return this.store.status(await this.store.visitor(network, now), now, meterConfig(this.env));
  }

  async startRun(opts: { network: string; model: string; scenario: string; recorder: boolean }) {
    const now = Date.now();
    const visitor = await this.store.visitor(opts.network, now);
    return this.store.startRun({ ...opts, visitor }, now, meterConfig(this.env));
  }

  async beginCall(opts: { id: string; token: string; estimate: number }) {
    return this.store.beginCall(opts, Date.now());
  }

  async endCall(opts: { id: string; model: string; neurons: number }) {
    return this.store.endCall(opts, Date.now());
  }

  async finishRun(opts: { id: string; token: string }) {
    return this.store.finishRun(opts, Date.now());
  }
}
