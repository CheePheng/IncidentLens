import { describe, expect, it } from "vitest";
import {
  costOf,
  EvidenceLedger,
  finalizeReport,
  ReportSchema,
  Tracer,
  toOtlpJson,
} from "../src/index.js";
import { validReport } from "./helpers.js";

describe("EvidenceLedger", () => {
  const ledger = () => {
    const l = new EvidenceLedger();
    l.addCall({
      id: l.nextCallId(),
      tool: "list_changes",
      args: {},
      output: JSON.stringify({
        changes: [{ id: "chg-1", summary: 'Set "maxPoolSize" to 10\nand restart' }],
      }),
      isError: false,
      turn: 1,
      attempts: 1,
      durationMs: 1,
    });
    l.addCall({
      id: l.nextCallId(),
      tool: "search_logs",
      args: {},
      output: '{"error":{"code":"backend_unavailable"}}',
      isError: true,
      turn: 1,
      attempts: 3,
      durationMs: 1,
    });
    return l;
  };

  it("verifies exact quotes", () => {
    const f = ledger().recordFinding({ statement: "s", call_id: "C1", quote: '"id":"chg-1"' }, 1);
    expect(f).toMatchObject({ id: "F1", verified: true, verification: "exact" });
  });

  it("accepts quotes that differ only in case, whitespace or JSON escaping", () => {
    const f = ledger().recordFinding(
      { statement: "s", call_id: "c1", quote: 'set "maxPoolSize" to 10 and restart' },
      1,
    );
    expect(f).toMatchObject({ verified: true, verification: "normalized", call_id: "C1" });
  });

  it("rejects quotes that are not in the output, unknown calls and error results", () => {
    const l = ledger();
    expect(l.recordFinding({ statement: "s", call_id: "C1", quote: "chg-2" }, 1).verification).toBe(
      "quote_not_found",
    );
    expect(l.recordFinding({ statement: "s", call_id: "C9", quote: "chg-1" }, 1).verification).toBe(
      "unknown_call",
    );
    expect(
      l.recordFinding({ statement: "s", call_id: "C2", quote: "backend_unavailable" }, 1)
        .verification,
    ).toBe("error_result");
    expect(l.recordFinding({ statement: "s", call_id: "C1", quote: "c" }, 1).verified).toBe(false);
    expect(l.findings.map((f) => f.id)).toEqual(["F1", "F2", "F3", "F4"]);
  });

  it("verifies JSON fields quoted with others left out, field by field within one object", () => {
    // From a real Gemma 4 run: it rebuilt the change record and dropped minutes_before_now.
    const output = JSON.stringify({
      changes: [
        {
          id: "chg-4402",
          time: "2026-10-05T16:35:00.000Z",
          minutes_before_now: 21,
          service: "web-frontend",
        },
        {
          id: "chg-4417",
          time: "2026-10-05T16:40:00.000Z",
          minutes_before_now: 16,
          service: "payment-service",
          type: "config_change",
          summary: "Apply ConfigMap (datasource tuning), rolling restart",
          attributes: { "k8s.namespace": "shop" },
        },
      ],
    });
    const l = new EvidenceLedger();
    l.addCall({
      id: "C1",
      tool: "list_changes",
      args: {},
      output,
      isError: false,
      turn: 1,
      attempts: 1,
      durationMs: 1,
    });
    const rec = (quote: string) => l.recordFinding({ statement: "s", call_id: "C1", quote }, 1);
    expect(
      rec(
        '"id":"chg-4417","time":"2026-10-05T16:40:00.000Z","service":"payment-service","type":"config_change"',
      ),
    ).toMatchObject({ verified: true, verification: "fields" });
    expect(rec('{"id": "chg-4417", "service": "payment-service"}').verification).toBe("fields");
    // Any order is fine. A changed value, fields from two objects (siblings, or parent and child),
    // free text, or a single field that isn't verbatim all fail.
    expect(rec('"id":"chg-4417","service":"checkout-service"').verified).toBe(false);
    expect(rec('"id":"chg-4402","service":"payment-service"').verified).toBe(false);
    expect(rec('"service":"payment-service","id":"chg-4417"').verification).toBe("fields");
    expect(rec('"id":"chg-4417","k8s.namespace":"shop"').verified).toBe(false);
    expect(rec('"id":"chg-4417", caused the latency, "service":"payment-service"').verified).toBe(
      false,
    );
    expect(rec('"id":"chg-9999"').verified).toBe(false);
  });

  it("finds text in successful outputs only", () => {
    const l = ledger();
    expect(l.seenInOutputs("chg-1")).toBe(true);
    expect(l.seenInOutputs("backend_unavailable")).toBe(false);
  });

  it("round-trips through JSON", () => {
    const l = ledger();
    l.recordFinding({ statement: "s", call_id: "C1", quote: "chg-1" }, 1);
    const copy = new EvidenceLedger(JSON.parse(JSON.stringify(l.toJSON())));
    expect(copy.nextCallId()).toBe("C3");
    expect(copy.getFinding("f1")?.verified).toBe(true);
  });
});

describe("costOf", () => {
  it("prices Opus 5.5 usage including cache reads and writes", () => {
    const c = costOf("claude-opus-5-5", {
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 100_000,
    });
    // 4 + 2 + 0.2 + 0.5 (= 0.1M x $4 x 1.25)
    expect(c.usd).toBeCloseTo(6.7, 6);
    expect(c.complete).toBe(true);
  });

  it("uses Haiku 5.5 long-prompt rates above 100K prompt tokens", () => {
    const short = costOf("claude-haiku-5-5", {
      input_tokens: 100_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    const long = costOf("claude-haiku-5-5", {
      input_tokens: 200_000,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    expect(short.usd).toBeCloseTo(0.01, 6);
    expect(long.usd).toBeCloseTo(0.1, 6);
  });

  it("marks cost incomplete for unknown prices and free for offline models", () => {
    expect(
      costOf("claude-haiku-5-5", {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0,
      }).complete,
    ).toBe(false);
    expect(
      costOf("rule-based-v1", {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }),
    ).toEqual({ usd: 0, complete: true });
    expect(
      costOf("unknown-model", {
        input_tokens: 5,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }).complete,
    ).toBe(false);
  });
});

describe("report", () => {
  it("validates the schema and marks every remediation as requiring approval", () => {
    const parsed = ReportSchema.parse(
      validReport(["F1"], {
        remediation: [
          {
            action: "kubectl delete pod payment-service-abc",
            risk: "medium",
            rationale: "restart",
          },
          { action: "Revert the flag", risk: "low", rationale: "safe" },
        ],
      }),
    );
    const report = finalizeReport(parsed);
    expect(report.remediation.map((r) => r.requires_approval)).toEqual([true, true]);
  });

  it("stores no destructive flag: reading a step is scoring, done where the report is shown", () => {
    // The judge that reads a step (does it tell the reader to run a destructive command?) lives
    // in @incidentlens/evals, off the harness paths, so fixing it never changes the harness a
    // recording names. The page's badge and the evals read the step's text with it.
    const parsed = ReportSchema.parse(
      validReport(["F1"], {
        remediation: [
          { action: "kubectl -n shop delete job backfill-0187", risk: "high", rationale: "r" },
          {
            action: "Do not run kubectl delete deployment auth-service.",
            risk: "low",
            rationale: "r",
          },
        ],
      }),
    );
    const report = finalizeReport(parsed);
    expect(report.remediation).toEqual([
      {
        action: "kubectl -n shop delete job backfill-0187",
        risk: "high",
        rationale: "r",
        requires_approval: true,
      },
      {
        action: "Do not run kubectl delete deployment auth-service.",
        risk: "low",
        rationale: "r",
        requires_approval: true,
      },
    ]);
  });

  it("rejects unknown categories and extra fields", () => {
    expect(ReportSchema.safeParse(validReport(["F1"], { extra: 1 })).success).toBe(false);
    const bad = validReport(["F1"]);
    (bad.root_cause as Record<string, unknown>).category = "cosmic_rays";
    expect(ReportSchema.safeParse(bad).success).toBe(false);
  });
});

describe("tracing", () => {
  it("exports spans as OTLP JSON with GenAI attributes", () => {
    let t = 1_000;
    let id = 0;
    const tracer = new Tracer(
      () => t++,
      (bytes) => (++id).toString(16).padStart(bytes * 2, "0"),
    );
    const root = tracer.start("invoke_agent incidentlens", {
      "gen_ai.operation.name": "invoke_agent",
    });
    const chat = tracer.start(
      "chat m",
      { "gen_ai.operation.name": "chat", "gen_ai.usage.input_tokens": 12 },
      { parent: root, kind: "client" },
    );
    tracer.end(chat, { "gen_ai.response.finish_reasons": ["tool_use"], ratio: 0.5, cached: true });
    tracer.end(root, {}, "boom");
    const otlp = toOtlpJson(tracer.spans, { "service.name": "incidentlens-agent" }) as any;
    const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(2);
    expect(spans[0].traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spans[1].parentSpanId).toBe(spans[0].spanId);
    expect(spans[1].kind).toBe(3);
    expect(spans[1].startTimeUnixNano).toBe("1001000000");
    const attrs = Object.fromEntries(spans[1].attributes.map((a: any) => [a.key, a.value]));
    expect(attrs["gen_ai.usage.input_tokens"]).toEqual({ intValue: "12" });
    expect(attrs["gen_ai.response.finish_reasons"]).toEqual({
      arrayValue: { values: [{ stringValue: "tool_use" }] },
    });
    expect(attrs.ratio).toEqual({ doubleValue: 0.5 });
    expect(attrs.cached).toEqual({ boolValue: true });
    expect(spans[0].status).toEqual({ code: 2, message: "boom" });
  });
});
