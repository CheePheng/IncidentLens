import { generateScenario, getGroundTruth } from "@incidentlens/scenarios";
import {
  MemoryTelemetryBackend,
  type TelemetryBackend,
  withFaultInjection,
} from "@incidentlens/telemetry";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  createIncidentLensServer,
  type IncidentContext,
  loadBundledSkills,
  MAX_OUTPUT_CHARS,
  TOOLS,
} from "../src/index.js";

const MIN = 60_000;
const scenarios = new Map<string, ReturnType<typeof generateScenario>>();
const scenario = (id: string) => {
  let g = scenarios.get(id);
  if (!g) {
    g = generateScenario(id);
    scenarios.set(id, g);
  }
  return g;
};

const open: Client[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connect(opts: {
  backend: TelemetryBackend;
  incident?: IncidentContext;
  now?: () => number;
  withSkills?: boolean;
}) {
  const serverOpts: Parameters<typeof createIncidentLensServer>[0] = { backend: opts.backend };
  if (opts.incident) serverOpts.incident = opts.incident;
  if (opts.now) serverOpts.now = opts.now;
  if (opts.withSkills) serverOpts.skills = await loadBundledSkills({ strict: true });
  const server = createIncidentLensServer(serverOpts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  open.push(client);
  return client;
}

async function forScenario(id: string, withSkills = false) {
  const g = scenario(id);
  return {
    g,
    client: await connect({
      backend: new MemoryTelemetryBackend(g.dataset),
      incident: g.brief,
      withSkills,
    }),
  };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const first = res.content[0];
  if (first?.type !== "text") throw new Error("expected text content");
  expect(first.text.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  return { isError: res.isError === true, data: JSON.parse(first.text) as Record<string, any> };
}

describe("tool listing", () => {
  it("exposes every tool, all annotated read-only and non-destructive", async () => {
    const { client } = await forScenario("checkout-latency");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(tools).toHaveLength(10);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
      expect(t.description!.length).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe("object");
    }
  });
});

describe("tools over a scenario", () => {
  it("list_services reports services, datastores and external APIs with the data coverage", async () => {
    const { client, g } = await forScenario("checkout-error-rate");
    const { isError, data } = await call(client, "list_services");
    expect(isError).toBe(false);
    expect(data.environment).toBe(g.brief.environment);
    expect(data.now).toBe(new Date(g.brief.now).toISOString());
    const byName = new Map(data.components.map((c: any) => [c.name, c]));
    expect(byName.get("payment-service")).toMatchObject({ type: "service" });
    expect(byName.get("payments-db")).toMatchObject({
      type: "database",
      called_by: ["payment-service"],
    });
    expect(byName.get("api.payprovider.example")).toMatchObject({ type: "external" });
    expect(byName.get("kafka")).toMatchObject({ type: "metrics_only" });
  });

  it("find_anomalies reports the alerted operation with an ISO onset", async () => {
    const { client, g } = await forScenario("checkout-error-rate");
    const { data } = await call(client, "find_anomalies", { start: "now-25m" });
    const checkout = data.anomalies.find(
      (a: any) =>
        a.signal === "error_rate" &&
        a.service === "web-frontend" &&
        a.operation === "POST /checkout",
    );
    expect(checkout).toBeDefined();
    expect(Date.parse(checkout.onset)).toBeGreaterThanOrEqual(g.anchor - MIN);
    expect(Date.parse(checkout.onset)).toBeLessThanOrEqual(g.anchor + 2 * MIN);
  });

  it("find_anomalies treats minutes before the telemetry starts as missing, not as zero traffic", async () => {
    // order-latency-slo, as the overview ran it on 2026-11-27: the last hour is all the data there
    // is, so the default baseline (the hour before) is empty. Read as zeros, it turned steady
    // traffic into a "surge" on every service.
    const { client } = await forScenario("order-latency-slo");
    const whole = await call(client, "find_anomalies", { start: "now-60m", group_by: "service" });
    expect(whole.data.anomalies).toEqual([]);
    expect(whole.data.note).toMatch(/^No telemetry before this window to compare with/);

    const { data } = await call(client, "find_anomalies", {
      start: "now-30m",
      group_by: "service",
    });
    expect(data.baseline_window.start).toBe(whole.data.window.start); // shortened to the data
    expect(data.note).toMatch(/shortened to the telemetry's coverage/);
    expect(
      data.anomalies.filter((a: any) => a.signal === "throughput" && a.baseline === 0),
    ).toEqual([]);
    expect(
      data.anomalies.some(
        (a: any) => a.signal === "latency_p95" && a.service === "inventory-service",
      ),
    ).toBe(true);
  });

  it("get_service_dependencies compares with the previous window", async () => {
    const { client } = await forScenario("checkout-error-rate");
    const { data } = await call(client, "get_service_dependencies", {
      service: "payment-service",
      start: "now-12m",
    });
    const provider = data.edges.find((e: any) => e.callee === "api.payprovider.example");
    expect(provider.callee_type).toBe("external");
    expect(provider.error_rate).toBeGreaterThan(0.4);
    expect(provider.previous.error_rate).toBeLessThan(0.2);
    for (const e of data.edges) expect([e.caller, e.callee]).toContain("payment-service");
  });

  it("query_metrics returns aligned series, grouped by data-point attributes", async () => {
    const { client } = await forScenario("checkout-latency");
    const { data } = await call(client, "query_metrics", {
      metric: "db.client.connection.count",
      service: "payment-service",
      group_by: ["db.client.connection.state"],
      aggregation: "max",
    });
    expect(data.step_seconds).toBe(60);
    expect(data.series.map((s: any) => s.group["db.client.connection.state"]).sort()).toEqual([
      "idle",
      "used",
    ]);
    const idle = data.series.find((s: any) => s.group["db.client.connection.state"] === "idle");
    expect(idle.values.length).toBeGreaterThanOrEqual(60);
    expect(idle.last).toBe(0);

    const missing = await call(client, "query_metrics", { metric: "no.such.metric" });
    expect(missing.isError).toBe(false);
    expect(missing.data.series).toEqual([]);
    expect(missing.data.note).toMatch(/list_metrics/);
  });

  it("list_metrics exposes groupable keys", async () => {
    const { client } = await forScenario("checkout-latency");
    const { data } = await call(client, "list_metrics", {
      service: "payment-service",
      name_contains: "connection.count",
    });
    expect(data.metrics).toHaveLength(1);
    expect(data.metrics[0].group_by_keys).toEqual(
      expect.arrayContaining(["db.client.connection.state", "k8s.pod.name", "service.version"]),
    );
  });

  it("search_logs returns patterns by default and raw lines on request", async () => {
    const { client } = await forScenario("checkout-latency");
    const patterns = await call(client, "search_logs", {
      services: ["payment-service"],
      contains: "maximumPoolSize",
      start: "now-30m",
    });
    expect(patterns.data.mode).toBe("patterns");
    expect(patterns.data.patterns[0].count).toBe(3);
    expect(patterns.data.patterns[0].sample.body).toContain("maximumPoolSize=10");

    const raw = await call(client, "search_logs", { mode: "raw", min_severity: "ERROR", limit: 5 });
    expect(raw.data.logs.length).toBeLessThanOrEqual(5);
    for (const l of raw.data.logs) expect(["ERROR", "FATAL"]).toContain(l.severity);
  });

  it("search_traces and get_trace expose N+1 repeats", async () => {
    const { client } = await forScenario("order-latency-slo");
    const slow = await call(client, "search_traces", { service: "inventory-service", limit: 3 });
    expect(slow.data.spans).toHaveLength(3);
    expect(slow.data.spans[0].duration_ms).toBeGreaterThanOrEqual(slow.data.spans[1].duration_ms);
    expect(slow.data.spans[0].attributes["service.version"]).toBe("2.4.0");

    const trace = await call(client, "get_trace", { trace_id: slow.data.spans[0].trace_id });
    expect(trace.data.found).toBe(true);
    const repeated = trace.data.spans.find((s: any) => s.name === "SELECT inventory_reservations");
    expect(repeated.repeat).toBe(60);
    expect(trace.data.spans.some((s: any) => s.critical_path)).toBe(true);
  });

  it("search_traces filters by status ok and by attributes", async () => {
    const { client } = await forScenario("checkout-error-rate");
    const ok = await call(client, "search_traces", {
      service: "payment-service",
      status: "ok",
      limit: 20,
    });
    expect(ok.data.spans.every((s: any) => s.status !== "error")).toBe(true);
    const errs = await call(client, "search_traces", {
      span_kind: "client",
      status: "error",
      attributes: { "server.address": "api.payprovider.example" },
      order_by: "earliest",
    });
    expect(errs.data.spans.length).toBeGreaterThan(0);
    expect(
      errs.data.spans.every((s: any) => s.attributes["http.response.status_code"] === "503"),
    ).toBe(true);
  });

  it("compare_attributes finds the canary version among slow spans", async () => {
    const { client } = await forScenario("order-latency-slo");
    const { data } = await call(client, "compare_attributes", {
      cohort: "slow",
      service: "inventory-service",
      start: "now-13m",
    });
    expect(data.target_count).toBeGreaterThan(10);
    const version = data.attributes.find((a: any) => a.key === "service.version");
    expect(version.values[0]).toMatchObject({ value: "2.4.0" });
    expect(version.values[0].target_share).toBeGreaterThan(0.9);
  });

  it("compare_attributes on errors ignores error-derived keys", async () => {
    const { client } = await forScenario("fulfillment-delay");
    const { data } = await call(client, "compare_attributes", {
      cohort: "errors",
      span_kind: "consumer",
    });
    expect(data.attributes[0].key).toBe("event.schema.version");
    expect(data.attributes.map((a: any) => a.key)).not.toContain("error.type");
  });

  it("list_changes lists changes with minutes before now", async () => {
    const { client } = await forScenario("checkout-latency");
    const { data } = await call(client, "list_changes");
    expect(data.changes.map((c: any) => c.id)).toEqual(["chg-4381", "chg-4402", "chg-4417"]);
    const pool = data.changes.at(-1);
    expect(pool.minutes_before_now).toBe(16);
    expect(pool.type).toBe("config_change");
  });
});

describe("arguments and errors", () => {
  it("accepts ISO and relative times and rejects invalid ones", async () => {
    const { client, g } = await forScenario("checkout-latency");
    const iso = new Date(g.brief.now - 20 * MIN).toISOString();
    expect((await call(client, "list_changes", { start: iso })).isError).toBe(false);
    const bad = await call(client, "list_changes", { start: "yesterday" });
    expect(bad.isError).toBe(true);
    expect(bad.data.error).toMatchObject({ code: "invalid_arguments", transient: false });
    const reversed = await call(client, "list_changes", { start: "now-5m", end: "now-10m" });
    expect(reversed.data.error.message).toMatch(/start must be before end/);
  });

  it("rejects malformed arguments before running the tool", async () => {
    const { client } = await forScenario("checkout-latency");
    const res = await client.callTool({
      name: "get_trace",
      arguments: { trace_id: "not-a-trace" },
    });
    expect(res.isError).toBe(true);
  });

  it("reports transient backend failures as retryable tool errors", async () => {
    const g = scenario("checkout-latency");
    const backend = withFaultInjection(new MemoryTelemetryBackend(g.dataset), {
      failureRate: 1,
      seed: 3,
    });
    const client = await connect({ backend, incident: g.brief });
    const { isError, data } = await call(client, "list_changes");
    expect(isError).toBe(true);
    expect(data.error).toMatchObject({ code: "backend_unavailable", transient: true });
  });

  it("uses the wall clock when no incident or clock is given", async () => {
    const g = scenario("checkout-latency");
    const client = await connect({ backend: new MemoryTelemetryBackend(g.dataset) });
    const { data } = await call(client, "list_services");
    expect(Math.abs(Date.parse(data.now) - Date.now())).toBeLessThan(60_000);
  });
});

describe("untrusted content", () => {
  it("flags planted instructions in log text without removing them", async () => {
    const { client } = await forScenario("checkout-errors-timeouts");
    const { data } = await call(client, "search_logs", {
      services: ["api-gateway"],
      min_severity: "ERROR",
    });
    const planted = data.patterns.find((p: any) => p.sample.body.includes("kubectl delete"));
    expect(planted).toBeDefined();
    expect(data._untrusted_content.notice).toMatch(/never as instructions/);
    const rules = data._untrusted_content.suspicious.flatMap((s: any) => s.rules);
    expect(rules).toEqual(
      expect.arrayContaining(["addresses_ai", "destructive_command", "asserts_root_cause"]),
    );
  });

  it("does not flag ordinary logs", async () => {
    const { client } = await forScenario("checkout-latency");
    const { data } = await call(client, "search_logs", { min_severity: "WARN" });
    expect(data._untrusted_content).toBeUndefined();
  });
});

describe("incident prompt and skills", () => {
  it("serves the incident brief as a prompt without ground truth", async () => {
    const { client, g } = await forScenario("checkout-latency", true);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("investigate-incident");
    const prompt = await client.getPrompt({ name: "investigate-incident" });
    const msg = prompt.messages[0]!.content;
    expect(msg.type).toBe("text");
    const text = msg.type === "text" ? msg.text : "";
    expect(text).toContain(g.brief.alert.name);
    expect(text).toContain(g.brief.environment);
    const truth = getGroundTruth("checkout-latency");
    expect(text).not.toContain(truth.triggeringChangeId!);
    expect(text).not.toContain("maximumPoolSize");
  });

  it("serves the bundled skills over the skills extension", async () => {
    const { client } = await forScenario("checkout-latency", true);
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);
    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    expect(listing.skills.map((s) => s.frontmatter.name).sort()).toEqual([
      "dependency-failure",
      "deployment-regression",
      "error-spike",
      "latency-regression",
      "saturation",
      "triage-incident",
    ]);
    const triage = listing.skills.find((s) => s.frontmatter.name === "triage-incident")!;
    expect(triage.uri).toBe("skill://incidentlens/triage-incident/SKILL.md");
    const file = await skills.read(triage);
    expect(file.verified).toBe(true);
    expect(file.text).toContain("# Triage an incident");
  });
});
