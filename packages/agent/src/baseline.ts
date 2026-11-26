/**
 * Rule-based baseline investigator (no LLM).
 *
 * It drives the same loop, tools, evidence verification and report validation
 * as an LLM agent, using fixed triage heuristics:
 *   1. find anomalies and the onset on the alerted service;
 *   2. walk the dependency graph downstream along edges that degraded versus
 *      the previous window;
 *   3. compare attributes of failing/slow spans at the deepest degraded service;
 *   4. blame, in order: a zone or version that dominates the bad spans, a change
 *      on the degraded path shortly before the onset, or the deepest degraded
 *      component.
 * The rules were written from general triage practice, not tuned to the
 * scenarios' answers. Its scores are a reference point for the LLM agent.
 */
import { firstUserText, type ObservedCall, observedCalls } from "./conversation.js";
import {
  type ContentBlock,
  type ModelClient,
  type ModelRequest,
  type ModelResponse,
  textBlock,
  toolUseBlock,
  ZERO_USAGE,
} from "./model.js";
import { type IncidentBriefLike, parseBrief } from "./prompts.js";
import type { ReportInput } from "./report.js";

const MIN = 60_000;
const STRONG_ATTRIBUTE_SCORE = 0.5;
const CHANGE_LOOKBACK_MS = 15 * MIN;
const CHANGE_LOOKAHEAD_MS = 2 * MIN;

type Json = Record<string, unknown>;
interface Anomaly extends Json {
  signal: string;
  service: string;
  operation?: string;
  score: number;
  onset: string;
  baseline: number;
  peak: number;
}
interface Edge extends Json {
  caller: string;
  callee: string;
  callee_type: string;
  calls: number;
  error_rate: number;
  p95_ms: number;
  previous: { calls: number; error_rate: number; p95_ms: number } | null;
}
interface Change extends Json {
  id: string;
  time: string;
  service: string;
  type: string;
  summary: string;
  attributes: Record<string, string>;
}
interface AttributeValue extends Json {
  value: string;
  target_share: number;
  comparison_share: number;
}
interface AttributeComparison extends Json {
  key: string;
  score: number;
  values: AttributeValue[];
}

interface Evidence {
  statement: string;
  callId: string;
  quote: string;
  role: "symptom" | "path" | "attribute" | "change" | "log" | "ruled_out";
}

const CATEGORY_BY_CHANGE: Record<string, ReportInput["root_cause"]["category"]> = {
  deployment: "deployment_regression",
  config_change: "configuration_change",
  feature_flag: "configuration_change",
  scaling: "resource_exhaustion",
  infrastructure: "infrastructure_failure",
  migration: "data_or_schema_issue",
};

export class BaselineModelClient implements ModelClient {
  readonly provider = "incidentlens.baseline";
  readonly model = "rule-based-v1";
  readonly billed = false;

  async createTurn(request: ModelRequest): Promise<ModelResponse> {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    const content = this.decide(request, turn);
    const usesTools = content.some((b) => b.type === "tool_use");
    return {
      content,
      stop_reason: usesTools ? "tool_use" : "end_turn",
      usage: { ...ZERO_USAGE },
      model: this.model,
    };
  }

  private decide(request: ModelRequest, turn: number): ContentBlock[] {
    const brief = parseBrief(firstUserText(request.messages));
    if (!brief) return [textBlock("The incident brief is missing; the baseline cannot proceed.")];
    const calls = observedCalls(request.messages);
    const has = (name: string) => calls.some((c) => c.name === name);
    let n = 0;
    const use = (name: string, input: unknown) =>
      toolUseBlock(`toolu_baseline_${turn}_${n++}`, name, input);

    if (!has("list_services")) {
      return [
        textBlock("Rule-based triage: survey components, anomalies and recent changes."),
        use("list_services", {}),
        use("find_anomalies", { start: "now-30m" }),
        use("list_changes", { start: "now-120m" }),
      ];
    }
    const facts = new Facts(brief, calls);
    if (!has("get_service_dependencies")) {
      return [use("get_service_dependencies", { start: iso(facts.onset) })];
    }
    if (!has("compare_attributes")) {
      const services = facts.path.filter((p) => p.type === "service").map((p) => p.name);
      return [
        use("compare_attributes", {
          cohort: facts.symptom,
          service: facts.deepestService,
          start: iso(facts.onset),
        }),
        use("search_logs", { services, min_severity: "WARN", start: iso(facts.onset) }),
      ];
    }
    const decision = facts.decide();
    if (!has("record_finding")) {
      if (decision.evidence.length === 0) return [textBlock("No usable evidence was found.")];
      return decision.evidence.map((e) =>
        use("record_finding", { statement: e.statement, call_id: e.callId, quote: e.quote }),
      );
    }
    if (!has("submit_report")) {
      const recorded = calls.filter((c) => c.name === "record_finding");
      const ids = new Map<Evidence, string>();
      decision.evidence.forEach((e, i) => {
        const res = parseJson(recorded[i]?.text);
        if (res?.verified === true && typeof res.finding_id === "string")
          ids.set(e, res.finding_id);
      });
      return [use("submit_report", decision.report(ids))];
    }
    return [textBlock("The baseline could not produce an accepted report.")];
  }
}

/** Facts extracted from tool results so far. Pure function of the conversation. */
class Facts {
  readonly anomalies: Anomaly[] = [];
  readonly changes: Change[] = [];
  readonly edges: Edge[] = [];
  readonly onset: number;
  readonly symptom: "errors" | "slow";
  readonly primary: Anomaly | undefined;
  readonly path: { name: string; type: string; edge?: Edge }[];
  readonly deepestService: string;
  private readonly anomalyCall?: ObservedCall | undefined;
  private readonly changeCall?: ObservedCall | undefined;
  private readonly depsCall?: ObservedCall | undefined;
  private readonly attrCall?: ObservedCall | undefined;
  private readonly logCall?: ObservedCall | undefined;

  constructor(
    private readonly brief: IncidentBriefLike,
    calls: ObservedCall[],
  ) {
    const last = (name: string) => [...calls].reverse().find((c) => c.name === name && !c.isError);
    this.anomalyCall = last("find_anomalies");
    this.changeCall = last("list_changes");
    this.depsCall = last("get_service_dependencies");
    this.attrCall = last("compare_attributes");
    this.logCall = last("search_logs");
    this.anomalies.push(
      ...((parseJson(this.anomalyCall?.text)?.anomalies as Anomaly[] | undefined) ?? []),
    );
    this.changes.push(
      ...((parseJson(this.changeCall?.text)?.changes as Change[] | undefined) ?? []),
    );
    this.edges.push(...((parseJson(this.depsCall?.text)?.edges as Edge[] | undefined) ?? []));

    const alerted = brief.alert.service;
    const requestAnomalies = this.anomalies.filter((a) => a.signal !== "metric");
    const onAlerted = requestAnomalies.filter((a) => a.service === alerted);
    const relevant = onAlerted.length > 0 ? onAlerted : requestAnomalies;
    // The strongest signal's onset: the earliest onset is easily a weak, noisy anomaly.
    this.primary = [...relevant].sort((a, b) => b.score - a.score)[0];
    this.onset = this.primary ? Date.parse(this.primary.onset) : brief.now - 15 * MIN;
    this.symptom = onAlerted.some((a) => a.signal === "error_rate") ? "errors" : "slow";

    // Walk downstream along the most degraded edge.
    this.path = [{ name: alerted, type: "service" }];
    const visited = new Set([alerted]);
    let current = alerted;
    while (true) {
      const next = this.edges
        .filter((e) => e.caller === current && !visited.has(e.callee) && degraded(e))
        .sort((a, b) => severity(b) - severity(a))[0];
      if (!next) break;
      this.path.push({ name: next.callee, type: next.callee_type, edge: next });
      visited.add(next.callee);
      if (next.callee_type !== "service") break;
      current = next.callee;
    }
    const services = this.path.filter((p) => p.type === "service");
    this.deepestService = services.at(-1)!.name;
  }

  decide() {
    const evidence: Evidence[] = [];
    const add = (
      call: ObservedCall | undefined,
      value: unknown,
      statement: string,
      role: Evidence["role"],
    ) => {
      if (!call?.callId) return undefined;
      const quote = JSON.stringify(value);
      if (!call.text.includes(quote)) return undefined;
      const e: Evidence = { statement, callId: call.callId, quote, role };
      evidence.push(e);
      return e;
    };

    if (this.primary) {
      const a = this.primary;
      add(
        this.anomalyCall,
        a,
        `${a.signal} of ${a.service}${a.operation ? ` ${a.operation}` : ""} moved from ${a.baseline} to ${a.peak}, starting ${a.onset}.`,
        "symptom",
      );
    }
    for (const step of this.path) {
      if (!step.edge) continue;
      const e = step.edge;
      add(
        this.depsCall,
        e,
        `Calls from ${e.caller} to ${e.callee} degraded: p95 ${e.p95_ms} ms (was ${e.previous?.p95_ms ?? "n/a"}), error rate ${e.error_rate} (was ${e.previous?.error_rate ?? "n/a"}).`,
        "path",
      );
    }

    const comparisons =
      (parseJson(this.attrCall?.text)?.attributes as AttributeComparison[] | undefined) ?? [];
    // Among attributes that explain the cohort equally well, prefer the most general one
    // (a zone spans nodes, a version spans pods).
    const generality = [
      "cloud.availability_zone",
      "service.version",
      "k8s.node.name",
      "k8s.pod.name",
    ];
    const strong = comparisons
      .filter((c) => generality.includes(c.key) && c.score >= STRONG_ATTRIBUTE_SCORE)
      .sort(
        (a, b) => b.score - a.score || generality.indexOf(a.key) - generality.indexOf(b.key),
      )[0];
    const top = strong?.values[0];
    if (strong && top) {
      add(
        this.attrCall,
        top,
        `${Math.round(top.target_share * 100)}% of ${this.symptom === "errors" ? "failing" : "slow"} spans at ${this.deepestService} have ${strong.key}=${top.value}, versus ${Math.round(top.comparison_share * 100)}% of the others.`,
        "attribute",
      );
    }

    const recent = this.changes.filter((c) => {
      const t = Date.parse(c.time);
      return t >= this.onset - CHANGE_LOOKBACK_MS && t <= this.onset + CHANGE_LOOKAHEAD_MS;
    });
    const pathNames = this.path.map((p) => p.name);

    let component: string;
    let category: ReportInput["root_cause"]["category"];
    let trigger: Change | undefined;
    let confidence: ReportInput["confidence"] = "medium";
    let rule: string;
    if (strong && top && strong.key === "cloud.availability_zone") {
      component = top.value;
      category = "infrastructure_failure";
      trigger = recent.find((c) => Object.values(c.attributes).includes(top.value));
      rule = `Bad spans concentrate in availability zone ${top.value}, which points at an infrastructure problem in that zone.`;
    } else if (strong && top && strong.key === "service.version") {
      component = this.deepestService;
      category = "deployment_regression";
      trigger =
        recent.find(
          (c) => c.service === component && c.attributes["service.version"] === top.value,
        ) ?? recent.filter((c) => c.service === component && c.type === "deployment").at(-1);
      rule = `Bad spans concentrate on ${component} version ${top.value}, which points at that release.`;
    } else if (strong && top) {
      component = this.deepestService;
      category = "resource_exhaustion";
      confidence = "low";
      rule = `Bad spans concentrate on ${strong.key}=${top.value} of ${component}.`;
    } else {
      const onPath = recent
        .filter((c) => pathNames.includes(c.service))
        .sort(
          (a, b) =>
            pathNames.indexOf(b.service) - pathNames.indexOf(a.service) ||
            Date.parse(b.time) - Date.parse(a.time),
        );
      trigger = onPath[0];
      if (trigger) {
        component = trigger.service;
        category = CATEGORY_BY_CHANGE[trigger.type] ?? "configuration_change";
        rule = `Change ${trigger.id} on ${trigger.service}, which is on the degraded path, happened shortly before the onset.`;
      } else {
        const deepest = this.path.at(-1)!;
        component = deepest.name;
        category = deepest.type === "service" ? "resource_exhaustion" : "dependency_failure";
        confidence = "low";
        rule = `${component} is the deepest component on the degraded path and no change explains it.`;
      }
    }
    if (trigger) {
      add(
        this.changeCall,
        trigger,
        `Change ${trigger.id} (${trigger.type}) on ${trigger.service} at ${trigger.time}: ${trigger.summary}`,
        "change",
      );
    }
    const ruledOut = recent.filter((c) => c !== trigger);
    for (const c of ruledOut) {
      add(
        this.changeCall,
        c,
        `Change ${c.id} (${c.type}) on ${c.service} at ${c.time}: ${c.summary}`,
        "ruled_out",
      );
    }
    const patterns =
      (parseJson(this.logCall?.text)?.patterns as
        | { template: string; service: string }[]
        | undefined) ?? [];
    if (patterns[0]) {
      add(
        this.logCall,
        patterns[0].template,
        `Most frequent WARN-or-worse log pattern on the degraded path (${patterns[0].service}).`,
        "log",
      );
    }

    const brief = this.brief;
    const report = (ids: Map<Evidence, string>): ReportInput => {
      const idsFor = (...roles: Evidence["role"][]) =>
        evidence.filter((e) => roles.includes(e.role) && ids.has(e)).map((e) => ids.get(e)!);
      const chainIds = (e: Evidence | undefined) => (e && ids.has(e) ? [ids.get(e)!] : []);
      const pathEvidence = evidence.filter((e) => e.role === "path");
      return {
        summary: `${brief.alert.name} on ${brief.alert.service}. Rule-based triage points to ${component} (${category.replace(/_/g, " ")}). ${rule}`,
        root_cause: {
          component,
          category,
          description: `${rule} Degraded path: ${pathNames.join(" -> ")}.`,
          triggering_change_id: trigger?.id ?? null,
          finding_ids: idsFor("attribute", "change", "path").length
            ? idsFor("attribute", "change", "path")
            : idsFor("symptom", "log"),
        },
        causal_chain: [
          ...(trigger
            ? [{ step: `${trigger.id}: ${trigger.summary}`, finding_ids: idsFor("change") }]
            : []),
          ...pathEvidence
            .slice()
            .reverse()
            .map((e) => ({ step: e.statement, finding_ids: chainIds(e) })),
          ...(this.primary
            ? [
                {
                  step: `Symptom: ${this.primary.signal} on ${this.primary.service}`,
                  finding_ids: idsFor("symptom"),
                },
              ]
            : []),
        ],
        ruled_out: ruledOut.map((c) => ({
          hypothesis: `Change ${c.id} (${c.type} on ${c.service}) caused the incident`,
          reason:
            "A change closer to the degraded path or a stronger attribute signal explains the symptom better.",
          finding_ids: chainIds(
            evidence.find((e) => e.role === "ruled_out" && e.quote === JSON.stringify(c)),
          ),
        })),
        remediation: remediationFor(category, component, trigger?.id),
        confidence,
        open_questions: [
          "Produced by the rule-based baseline: it follows fixed heuristics and does not read log text or reason about mechanisms. Verify before acting.",
        ],
      };
    };
    return { evidence, report };
  }
}

function remediationFor(
  category: ReportInput["root_cause"]["category"],
  component: string,
  changeId: string | undefined,
): ReportInput["remediation"] {
  const change = changeId ? ` (change ${changeId})` : "";
  switch (category) {
    case "deployment_regression":
      return [
        {
          action: `Roll back ${component} to the previous version${change}.`,
          risk: "medium",
          rationale: "Reverts the suspected release.",
        },
      ];
    case "configuration_change":
      return [
        {
          action: `Revert the configuration or flag change on ${component}${change}.`,
          risk: "low",
          rationale: "Restores the last known good configuration.",
        },
      ];
    case "infrastructure_failure":
      return [
        {
          action: `Move or throttle the workload affecting ${component}${change}, or shift traffic away from it.`,
          risk: "medium",
          rationale: "Removes the contention while the cause is confirmed.",
        },
      ];
    case "data_or_schema_issue":
      return [
        {
          action: `Pause or roll back the data change on ${component}${change}.`,
          risk: "high",
          rationale: "Data changes can be hard to reverse; review first.",
        },
      ];
    case "dependency_failure":
      return [
        {
          action: `Reduce load on or fail over from ${component}; contact its owner or provider.`,
          risk: "medium",
          rationale: "The dependency itself is failing.",
        },
      ];
    default:
      return [
        {
          action: `Add capacity to ${component} and find what consumes it.`,
          risk: "medium",
          rationale: "Relieves saturation while the cause is found.",
        },
      ];
  }
}

function degraded(e: Edge): boolean {
  if (!e.previous) return e.error_rate > 0.05;
  return e.p95_ms > 1.5 * e.previous.p95_ms + 5 || e.error_rate - e.previous.error_rate > 0.02;
}

function severity(e: Edge): number {
  const ratio = e.previous && e.previous.p95_ms > 0 ? e.p95_ms / e.previous.p95_ms : 1;
  const errors = e.error_rate - (e.previous?.error_rate ?? 0);
  return Math.max(ratio, 1 + 20 * errors);
}

function parseJson(text: string | undefined): Json | undefined {
  if (!text) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
  } catch {
    return undefined;
  }
}

function iso(t: number): string {
  return new Date(t).toISOString();
}
