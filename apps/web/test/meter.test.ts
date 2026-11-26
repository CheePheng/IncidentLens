import { describe, expect, it } from "vitest";
import { type MeterConfig, MeterStore } from "../worker/meter-store.js";
import { memorySql } from "./sqlite.js";

const cfg: MeterConfig = {
  dailyCap: 2000,
  runReserve: 700,
  recorderRunReserve: 1600,
  visitorRunsPerDay: 1,
  runTtlMs: 20 * 60_000,
  liveRuns: true,
};
const T = Date.UTC(2026, 10, 26, 12, 0);

async function setup() {
  const store = new MeterStore(memorySql());
  const visitor = await store.visitor("203.0.113.7", T);
  return { store, visitor };
}

describe("MeterStore", () => {
  it("reserves a run, checks calls against the reservation and records spend", async () => {
    const { store, visitor } = await setup();
    const run = await store.startRun(
      { visitor, model: "gemma-4", scenario: "checkout-latency", recorder: false },
      T,
      cfg,
    );
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.reserved).toBe(700);
    expect(store.status(visitor, T, cfg)).toMatchObject({
      available: 1300,
      spent: 0,
      visitorRunsLeft: 0,
    });

    expect(await store.beginCall({ id: run.id, token: run.token, estimate: 120 }, T)).toMatchObject(
      { ok: true },
    );
    expect(store.endCall({ id: run.id, model: "gemma-4", neurons: 95.5 }, T)).toEqual({
      spent: 95.5,
      reserved: 700,
    });
    // Outstanding = 700 - 95.5; spent = 95.5 → available = 2000 - 700.
    expect(store.status(visitor, T, cfg)).toMatchObject({ spent: 95.5, available: 1300 });

    // A call that would overrun the reservation is refused.
    expect(await store.beginCall({ id: run.id, token: run.token, estimate: 650 }, T)).toMatchObject(
      {
        ok: false,
        code: "run_budget_exhausted",
      },
    );

    // Finishing releases the unused part of the reservation.
    expect(await store.finishRun({ id: run.id, token: run.token }, T)).toBe(true);
    expect(store.status(visitor, T, cfg).available).toBe(Math.floor(2000 - 95.5));
    expect(await store.beginCall({ id: run.id, token: run.token, estimate: 1 }, T)).toMatchObject({
      ok: false,
      code: "run_finished",
    });
  });

  it("rejects wrong tokens and expired runs", async () => {
    const { store, visitor } = await setup();
    const run = await store.startRun(
      { visitor, model: "gemma-4", scenario: "s", recorder: false },
      T,
      cfg,
    );
    if (!run.ok) throw new Error("expected a run");
    expect(
      await store.beginCall({ id: run.id, token: "0".repeat(48), estimate: 1 }, T),
    ).toMatchObject({
      code: "unknown_run",
    });
    expect(
      await store.beginCall({ id: run.id, token: run.token, estimate: 1 }, T + cfg.runTtlMs),
    ).toMatchObject({
      code: "run_expired",
    });
    // An expired run no longer holds its reservation.
    expect(store.status(visitor, T + cfg.runTtlMs, cfg).available).toBe(2000);
  });

  it("limits visitor runs per day but not recorder runs, and keeps the daily cap", async () => {
    const { store, visitor } = await setup();
    const first = await store.startRun(
      { visitor, model: "gemma-4", scenario: "s", recorder: false },
      T,
      cfg,
    );
    expect(first.ok).toBe(true);
    const second = await store.startRun(
      { visitor, model: "gemma-4", scenario: "s", recorder: false },
      T,
      cfg,
    );
    expect(second).toMatchObject({ ok: false, code: "visitor_limit" });

    // 700 reserved; a recorder run reserves 1600 → over the 2000 cap.
    const recorder = await store.startRun(
      { visitor, model: "gemma-4", scenario: "s", recorder: true },
      T,
      cfg,
    );
    expect(recorder).toMatchObject({ ok: false, code: "daily_cap" });

    // Another visitor can still start one (700 + 700 ≤ 2000), a third cannot.
    const other = await store.visitor("198.51.100.1", T);
    expect(
      (
        await store.startRun(
          { visitor: other, model: "gemma-4", scenario: "s", recorder: false },
          T,
          cfg,
        )
      ).ok,
    ).toBe(true);
    const third = await store.visitor("198.51.100.2", T);
    expect(
      await store.startRun(
        { visitor: third, model: "gemma-4", scenario: "s", recorder: false },
        T,
        cfg,
      ),
    ).toMatchObject({
      ok: false,
      code: "daily_cap",
    });
  });

  it("starts a new day at 00:00 UTC with a new visitor key", async () => {
    const { store, visitor } = await setup();
    const run = await store.startRun(
      { visitor, model: "gemma-4", scenario: "s", recorder: false },
      T,
      cfg,
    );
    if (!run.ok) throw new Error("expected a run");
    store.endCall({ id: run.id, model: "gemma-4", neurons: 600 }, T);
    await store.finishRun({ id: run.id, token: run.token }, T);

    const tomorrow = Date.UTC(2026, 10, 27, 0, 0, 1);
    const sameNetworkTomorrow = await store.visitor("203.0.113.7", tomorrow);
    expect(sameNetworkTomorrow).not.toBe(visitor);
    expect(store.status(sameNetworkTomorrow, tomorrow, cfg)).toMatchObject({
      day: "2026-11-27",
      spent: 0,
      available: 2000,
      visitorRunsLeft: 1,
    });
  });

  it("refuses visitor runs when live runs are switched off", async () => {
    const { store, visitor } = await setup();
    expect(
      await store.startRun({ visitor, model: "gemma-4", scenario: "s", recorder: false }, T, {
        ...cfg,
        liveRuns: false,
      }),
    ).toMatchObject({ ok: false, code: "live_runs_off" });
  });
});
