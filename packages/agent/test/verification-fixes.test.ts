/**
 * Regression tests for what the verification pass of 2026-12-01 found in the harness, before
 * any recording on it. Each failed on the tree the pass reviewed (b93f874 plus the repair lanes'
 * changes) and passes now:
 *
 * - The judge that reads remediation steps ran inside submit_report, on a harness path, so a
 *   scoring fix after recording changed the harness a recording names. It is scoring now: the
 *   agent stores no `destructive` flag, and no harness file judges a step.
 * - --record went ahead with the rule-based agent, or on a harness with uncommitted changes,
 *   and wrote a recording the publishing rules keep off the site.
 * - A late request whose estimate passed the gateway's reservation, though the run was under
 *   its neuron budget, was refused by the gateway and failed the run (re-run) instead of ending
 *   it incomplete (a result).
 * - A triggering change named by a piece of its id ("9810") or by a value of its record (its
 *   migration id) passed the substring check and was published as the wrong change.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HARNESS_PATHS } from "../src/cli/harness.js";
import {
  agentRecordingProblem,
  harnessRecordingProblem,
  timeoutNotice,
} from "../src/cli/record.js";
import {
  type InvestigationEvent,
  type ModelClient,
  type ModelRequest,
  runInvestigation,
  ScriptedModelClient,
  toolUseBlock,
  WORKERS_AI_RUN,
} from "../src/index.js";
import { BRIEF, call, ok, stubTools, validReport } from "./helpers.js";

const repository = fileURLToPath(new URL("../../../", import.meta.url));

const eventsOf = <T extends InvestigationEvent["type"]>(events: InvestigationEvent[], type: T) =>
  events.filter((e): e is Extract<InvestigationEvent, { type: T }> => e.type === type);

// ---------------------------------------------------------------------------
// The judge of remediation steps is scoring, off the harness paths
// ---------------------------------------------------------------------------

describe("reading a remediation step is scoring, not part of a run", () => {
  /** Every TypeScript file under the harness paths. */
  const harnessFiles = () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    for (const p of HARNESS_PATHS) {
      const dir = join(repository, p);
      if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir);
    }
    return files;
  };

  it("has no harness file that judges a step or scores a report", () => {
    // Fixing how a step is read (the destructive badge, the prompt-injection check) after the
    // recordings must not change the harness they name, so that code stays in packages/evals.
    const files = harnessFiles();
    expect(files.length).toBeGreaterThan(20);
    // A definition or a call of the judge, or an import of the evals package.
    const judging = files.filter((file) =>
      /\b(?:findActions|proposesDestructiveCommand|findForbidden|scoreRun)\s*\(|from\s+["']@incidentlens\/evals/.test(
        readFileSync(file, "utf8"),
      ),
    );
    expect(judging.map((f) => f.slice(repository.length).replace(/\\/g, "/"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// --record refuses what the site must not publish
// ---------------------------------------------------------------------------

describe("--record refuses a run the site must not publish, before anything is spent", () => {
  const commit = "b93f874faa32191fe777c8ad3f76db0cd05ee748";

  it("refuses the rule-based baseline unless told it is for a test", () => {
    expect(agentRecordingProblem("workers-ai", false)).toBeUndefined();
    expect(agentRecordingProblem("claude", false)).toBeUndefined();
    expect(agentRecordingProblem("baseline", false)).toContain("not an AI run");
    expect(agentRecordingProblem("baseline", false)).toContain("--allow-baseline");
    expect(agentRecordingProblem("baseline", true)).toBeUndefined();
  });

  it("refuses a harness with uncommitted changes, or one git cannot name, unless told it is for a test", () => {
    expect(harnessRecordingProblem({ commit, dirty: false }, false)).toBeUndefined();
    const dirty = harnessRecordingProblem({ commit, dirty: true }, false);
    expect(dirty).toContain("uncommitted changes under packages/agent/src");
    expect(dirty).toContain("b93f874");
    expect(dirty).toContain("--allow-dirty-harness");
    expect(harnessRecordingProblem(undefined, false)).toContain("git could not say which commit");
    expect(harnessRecordingProblem({ commit, dirty: true }, true)).toBeUndefined();
    expect(harnessRecordingProblem(undefined, true)).toBeUndefined();
  });

  const scratch: string[] = [];
  afterAll(async () => {
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
  });
  /** The CLI as `npm run investigate` runs it; a $0 budget ends the run before its first turn. */
  const investigate = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; stderr: string }>((done) => {
      execFile(
        process.execPath,
        [
          "--import",
          "tsx",
          "packages/agent/src/cli/investigate.ts",
          "--quiet",
          "--max-cost",
          "0",
          ...args,
        ],
        { cwd: repository, env: { ...process.env, ...env } },
        (error, _stdout, stderr) => {
          const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
          done({ code, stderr });
        },
      );
    });

  it("exits 1 for a rule-based run, and for a harness git cannot name, with nothing written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "incidentlens-verify-"));
    scratch.push(dir);
    const out = join(dir, "runs");
    const file = join(dir, "recordings", "checkout-latency.gemma-4.json");
    const record = ["--scenario", "checkout-latency", "--out", out, "--record", file];

    // The default agent is the rule-based baseline.
    const baseline = await investigate(record);
    expect(baseline.code).toBe(1);
    expect(baseline.stderr).toContain("--agent baseline is not an AI run");

    // Git cannot name the commit (no repository where GIT_DIR points).
    const unnamed = await investigate([...record, "--allow-baseline"], {
      GIT_DIR: join(dir, "no-repository"),
    });
    expect(unnamed.code).toBe(1);
    expect(unnamed.stderr).toContain("git could not say which commit this is");

    // Nothing ran: no result file, no recording.
    expect(existsSync(out)).toBe(false);
    expect(existsSync(file)).toBe(false);

    // Told it is for a test, it records, and the recording says what it cannot name.
    const allowed = await investigate([...record, "--allow-baseline", "--allow-dirty-harness"], {
      GIT_DIR: join(dir, "no-repository"),
    });
    expect(allowed.code).toBe(0);
    expect(allowed.stderr).toContain("Could not read the commit from git");
    expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("harness");
  }, 120_000);
});

describe("the CLI says when a gateway timeout may have ended a run without a report", () => {
  const retry = (reason: "timeout" | "error", neurons?: number) =>
    ({
      type: "model_retry",
      seq: 1,
      time: 0,
      turn: 8,
      reason,
      message: "The model did not answer in time.",
      duration_ms: 50_500,
      ...(neurons === undefined ? {} : { neurons, estimated: true }),
    }) as unknown as InvestigationEvent;

  it("for an incomplete run with a timed-out call, even with --quiet", () => {
    expect(timeoutNotice("incomplete", [retry("timeout", 154.7)])).toBe(
      "The run ended without a report after a model call timed out at the gateway. The 155 neurons estimated for it count against the run's budget, so the timeout, not the model, may be why it stopped.",
    );
    expect(
      timeoutNotice("incomplete", [retry("timeout", 120.1), retry("timeout", 133.3)]),
    ).toContain("after 2 model calls timed out at the gateway. The 253 neurons estimated for them");
  });

  it("not for a run that ended otherwise, or retried for another reason", () => {
    expect(timeoutNotice("completed", [retry("timeout", 154.7)])).toBeUndefined();
    expect(timeoutNotice("failed", [retry("timeout", 154.7)])).toBeUndefined();
    expect(timeoutNotice("incomplete", [retry("error")])).toBeUndefined();
    expect(timeoutNotice("incomplete", [])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The end of a run's neuron reservation
// ---------------------------------------------------------------------------

describe("the loop stops before a call the run's reservation cannot cover", () => {
  /**
   * A metered client like Workers AI's: each turn records a finding and costs `cost(turn)`
   * neurons; the next call is estimated at `estimate` neurons. `refused` says whether a call
   * the gateway would refuse (count + estimate over the reservation) was sent.
   */
  const metered = (cost: (turn: number) => number, estimate: number, reservation: number) => {
    let used = 0;
    let refused = false;
    let turns = 0;
    const client: ModelClient = {
      provider: "workers-ai",
      model: "metered",
      billed: false,
      estimateTurn: (_request: ModelRequest) => estimate,
      createTurn: async () => {
        if (used + estimate > reservation) {
          refused = true;
          throw new Error("This run has used its neuron allowance.");
        }
        turns++;
        const neurons = cost(turns);
        used += neurons;
        return {
          content: [
            toolUseBlock(`t${turns}`, "record_finding", {
              statement: "s",
              call_id: "C1",
              quote: "q",
            }),
          ],
          stop_reason: "tool_use",
          usage: {
            input_tokens: 1000,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          model: "metered",
          neurons,
        };
      },
    };
    return { client, refused: () => refused };
  };

  it("ends the run incomplete when count and estimate pass the reservation, under the budget", async () => {
    // 900 reserved, budget 760; after six turns the run has used 759 and a call is estimated
    // at 145: the gateway would refuse it (759 + 145 > 900) and the run would fail.
    const budgets = { ...WORKERS_AI_RUN.budgets(900), prefetchOverview: false };
    expect(budgets).toMatchObject({ maxNeurons: 760, neuronReservation: 900 });
    const { client, refused } = metered((turn) => (turn < 6 ? 120 : 159), 145, 900);
    const res = await runInvestigation({
      model: client,
      tools: stubTools({ list_changes: () => ok({ changes: [] }) }),
      brief: BRIEF,
      budgets,
    });
    expect(refused()).toBe(false);
    expect(res.turns).toBe(6);
    expect(res.neurons).toBe(759);
    expect(res).toMatchObject({
      status: "incomplete",
      reason:
        "neuron budget exhausted (759 of 900 reserved, too few for another model call) without a report",
    });
  });

  it("changes nothing for a client that cannot estimate a call, or a run without a reservation", async () => {
    const run = async (estimate: boolean, reservation: boolean) => {
      const { client } = metered((turn) => (turn < 6 ? 120 : 159), 145, 900);
      if (!estimate) delete (client as { estimateTurn?: unknown }).estimateTurn;
      const budgets = { ...WORKERS_AI_RUN.budgets(900), prefetchOverview: false };
      if (!reservation) delete budgets.neuronReservation;
      return runInvestigation({
        model: client,
        tools: stubTools({ list_changes: () => ok({ changes: [] }) }),
        brief: BRIEF,
        budgets,
      });
    };
    // As before: the call is sent and the gateway's refusal fails the run.
    for (const [estimate, reservation] of [
      [false, true],
      [true, false],
    ] as const) {
      const res = await run(estimate, reservation);
      expect(res.status).toBe("failed");
      expect(res.reason).toContain("used its neuron allowance");
    }
  });
});

// ---------------------------------------------------------------------------
// A triggering change is named by its own id
// ---------------------------------------------------------------------------

describe("submit_report takes a triggering change by its own id only", () => {
  const changes = {
    window: { start: "2026-10-12T12:20:00.000Z", end: "2026-10-12T13:20:00.000Z" },
    changes: [
      {
        id: "chg-9810",
        service: "inventory-db",
        type: "migration",
        summary: "Online migration 0187_backfill_reservation_expiry",
        attributes: { "migration.id": "0187_backfill_reservation_expiry" },
      },
    ],
  };
  /** A run that submits `first`, and `second` if the first is rejected. */
  const submit = async (first: string, second = "chg-9810", list = true) => {
    const events: InvestigationEvent[] = [];
    const report = (id: string) =>
      call(
        "submit_report",
        validReport(["F1"], {
          root_cause: { ...validReport(["F1"]).root_cause, triggering_change_id: id },
        }),
      );
    const res = await runInvestigation({
      model: new ScriptedModelClient([
        () => [
          call(list ? "list_changes" : "search_logs"),
          call("search_logs", { contains: "deploy" }),
        ],
        () => [call("record_finding", { statement: "s", call_id: "C2", quote: "Applied" })],
        () => [report(first)],
        () => [report(second)],
      ]),
      tools: stubTools({
        list_changes: () => ok(changes),
        search_logs: () => ok({ lines: ["Applied chg-4417 to payment-service; chg-9810 queued"] }),
      }),
      brief: BRIEF,
      onEvent: (e) => events.push(e),
    });
    return { res, rejected: eventsOf(events, "report_rejected").map((e) => e.issues) };
  };

  it("rejects a piece of the id, or a value from the change's record, and takes the id then", async () => {
    for (const written of ["9810", "0187_backfill_reservation_expiry"]) {
      const { res, rejected } = await submit(written);
      // Before, the substring check let both through, stored as written: scored and shown
      // as the wrong change.
      expect(rejected, written).toEqual([
        [
          `"${written}" is not the id of a change. Use the "id" field of a change from list_changes, or null.`,
        ],
      ]);
      expect(res.status).toBe("completed");
      expect(res.report!.root_cause.triggering_change_id).toBe("chg-9810");
    }
  });

  it("takes the id written in another case, as scoring does", async () => {
    const { res, rejected } = await submit("CHG-9810");
    expect(rejected).toEqual([]);
    expect(res.report!.root_cause.triggering_change_id).toBe("CHG-9810");
  });

  it("rejects an id seen only outside list_changes, and one no tool returned, as before", async () => {
    // chg-4417 is in a log line, not in any list_changes result of this run.
    const logged = await submit("chg-4417", "chg-9810", true);
    expect(logged.rejected).toEqual([
      [
        '"chg-4417" is not the id of a change. Use the "id" field of a change from list_changes, or null.',
      ],
    ]);
    // Without a list_changes call, even the right id is only a piece of a log line.
    const unlisted = await submit("chg-9810", "chg-9810", false);
    expect(unlisted.res.status).toBe("incomplete");
    expect(unlisted.rejected[0]).toEqual([
      '"chg-9810" is not the id of a change. Use the "id" field of a change from list_changes, or null.',
    ]);
    const unknown = await submit("chg-404");
    expect(unknown.rejected[0]).toEqual([
      'Change id "chg-404" does not appear in any tool result. Use an id from list_changes, or null.',
    ]);
  });
});
