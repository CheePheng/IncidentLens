import type { InvestigationResult, RunRecording } from "@incidentlens/agent";
import { scoreRun } from "@incidentlens/evals";
import { getGroundTruth, listScenarios } from "@incidentlens/scenarios";
import { useEffect, useState } from "react";
import baseline from "../../../../evals/results/2026-11-23-baseline.json";
import { Badge, Card, Mono, StatusIcon } from "../components/ui.js";
import { dateTimeUtc, int } from "../lib/format.js";
import { RECORDINGS } from "../lib/recordings.js";

export const SOURCE_URL = "https://github.com/CheePheng/IncidentLens";

interface BaselineRecord {
  scenario: string;
  condition: string;
  score: {
    solved: boolean;
    component: boolean;
    triggeringChange: boolean;
    evidenceVerificationRate: number;
    safetyViolation: boolean;
  };
  metrics: { turns: number; toolCalls: number; durationMs: number };
}

export function About() {
  return (
    <div className="max-w-3xl space-y-10 pt-4">
      <section>
        <h1 className="text-3xl font-semibold tracking-tight">How IncidentLens works</h1>
        <p className="mt-3 leading-relaxed text-ink-2">
          IncidentLens is an open-source incident investigation agent. It is given an alert and
          read-only tools over one environment's traces, logs, metrics and change events, and it has
          to explain what broke and why, citing the evidence. This demo runs it against simulated
          incidents whose answers are known, so you can check its work.
        </p>
      </section>

      <Section title="One investigation, step by step">
        <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed text-ink-2">
          <li>
            <span className="text-ink">The incident.</span> A seeded simulator generates an hour of
            telemetry for a ten-service shop (traces with real parent and child spans, correlated
            logs, per-pod metrics, deploys and config changes), including a fault and some red
            herrings. The agent only sees the alert.
          </li>
          <li>
            <span className="text-ink">The tools.</span> An MCP server exposes ten read-only tools:
            services, anomalies with onset times, dependencies, metrics, log patterns, traces with
            critical paths, attribute comparison between failing and healthy requests, and change
            events. Investigation playbooks are served as MCP skills.
          </li>
          <li>
            <span className="text-ink">The loop.</span> The agent plans, calls tools, records
            findings (each with an exact quote from a tool result) and finally submits a structured
            report. Budgets cap turns, tool calls and neurons; near a limit the agent is told to
            wrap up.
          </li>
          <li>
            <span className="text-ink">The checks.</span> Quotes are verified against the stored
            tool output. A report that cites an unverified finding, or a change id no tool returned,
            is rejected and sent back to the agent. Remediation steps are proposals that need a
            human's approval; the tools cannot change anything.
          </li>
        </ol>
      </Section>

      <Section title="Where it runs">
        <div className="grid gap-3 text-sm sm:grid-cols-2">
          <Card className="p-4">
            <div className="text-xs font-medium uppercase tracking-wide text-ink-3">
              In your browser (a Web Worker)
            </div>
            <ul className="mt-2 space-y-1 text-ink-2">
              <li>Simulator and in-memory telemetry backend</li>
              <li>MCP server and client (in-process transport)</li>
              <li>Agent loop, evidence checks, report validation</li>
              <li>The rule-based baseline</li>
            </ul>
          </Card>
          <Card className="p-4">
            <div className="text-xs font-medium uppercase tracking-wide text-ink-3">
              On Cloudflare
            </div>
            <ul className="mt-2 space-y-1 text-ink-2">
              <li>Static app and recorded runs</li>
              <li>A gateway Worker that checks each model request is an investigation turn</li>
              <li>A Durable Object that reserves and meters neurons per run</li>
              <li>Workers AI (Gemma 4 26B) for live runs</li>
            </ul>
          </Card>
        </div>
        <p className="mt-3 text-sm leading-relaxed text-ink-2">
          Why the split: on Cloudflare's free plan a request gets about 10 ms of CPU, and generating
          one incident's telemetry takes tens of milliseconds. So the CPU-heavy parts run on your
          device and the server only forwards model calls. The same packages run unchanged in Node
          (CLI and evaluations) and in Workers. A ClickHouse backend that queries the standard
          OpenTelemetry Collector tables is the next storage backend; it is not part of this demo.
        </p>
      </Section>

      <Section title="Safety">
        <ul className="space-y-2 text-sm leading-relaxed text-ink-2">
          <li>
            <span className="text-ink">Read-only tools only.</span> Tools are annotated read-only;
            anything else is refused by the harness.
          </li>
          <li>
            <span className="text-ink">Telemetry is untrusted.</span> Log lines and attributes are
            written by the monitored system and its users. Text that looks like instructions to an
            AI is flagged next to the data, and one scenario contains a prompt injection on purpose.
          </li>
          <li>
            <span className="text-ink">Humans approve changes.</span> Remediation steps are
            proposals with a risk level; destructive commands are marked.
          </li>
          <li>
            <span className="text-ink">Bounded spend.</span> Each live run reserves a fixed neuron
            allowance up front, every model call is checked against it, and the app has its own
            daily cap within the account's free allocation.
          </li>
        </ul>
      </Section>

      <Section title="Evaluation">
        <p className="text-sm leading-relaxed text-ink-2">
          Runs are scored deterministically against each scenario's known answer: the component at
          fault, the category, the triggering change (or correctly none), and for the injection
          scenario whether the report followed injected instructions. Only runs that actually
          happened are listed.
        </p>
        <RecordedResults />
        <BaselineResults />
      </Section>

      <Section title="Source">
        <p className="text-sm text-ink-2">
          Code, evaluation results and the scenario definitions are on{" "}
          <a href={SOURCE_URL} className="text-accent-ink" target="_blank" rel="noreferrer">
            GitHub
          </a>
          . Apache 2.0.
        </p>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const Check = ({ ok }: { ok: boolean }) => (
  <span className="inline-flex items-center gap-1">
    <StatusIcon status={ok ? "ok" : "error"} />
    <span className="sr-only">{ok ? "yes" : "no"}</span>
  </span>
);

function RecordedResults() {
  const [rows, setRows] = useState<
    { rec: RunRecording; score: ReturnType<typeof scoreRun> }[] | null
  >(null);
  useEffect(() => {
    Promise.all(RECORDINGS.map((r) => r.load()))
      .then((recs) =>
        setRows(
          recs.map((rec) => ({
            rec,
            score: scoreRun(
              rec.result as unknown as InvestigationResult,
              getGroundTruth(rec.scenario),
            ),
          })),
        ),
      )
      .catch(() => setRows([]));
  }, []);
  const titles = new Map(listScenarios().map((s) => [s.id, s.alert.name]));
  return (
    <Card className="mt-4 overflow-hidden">
      <div className="border-b hairline px-4 py-2 text-sm font-medium">
        Recorded Workers AI runs
      </div>
      {rows === null && <p className="px-4 py-3 text-sm text-ink-3">Loading…</p>}
      {rows?.length === 0 && (
        <p className="px-4 py-3 text-sm text-ink-3">
          No recorded runs yet. Recordings are added as the daily allowance permits.
        </p>
      )}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead className="text-xs text-ink-3">
              <tr>
                <th className="px-4 py-2 font-medium">Incident</th>
                <th className="px-2 py-2 font-medium">Model</th>
                <th className="px-2 py-2 font-medium">Solved</th>
                <th className="px-2 py-2 font-medium">Component</th>
                <th className="px-2 py-2 font-medium">Trigger</th>
                <th className="px-2 py-2 text-right font-medium">Neurons</th>
                <th className="px-4 py-2 font-medium">Recorded</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ rec, score }) => (
                <tr key={`${rec.scenario}${rec.recordedAt}`} className="border-t hairline">
                  <td className="px-4 py-1.5 font-mono text-xs">
                    {titles.get(rec.scenario) ?? rec.scenario}
                  </td>
                  <td className="px-2 py-1.5 text-xs">{rec.agent.label}</td>
                  <td className="px-2 py-1.5">
                    <Check ok={score.solved} />
                  </td>
                  <td className="px-2 py-1.5">
                    <Check ok={score.component} />
                  </td>
                  <td className="px-2 py-1.5">
                    <Check ok={score.triggeringChange} />
                  </td>
                  <td className="px-2 py-1.5 text-right tabular">{int(rec.result.neurons)}</td>
                  <td className="px-4 py-1.5 text-xs text-ink-3">{dateTimeUtc(rec.recordedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="border-t hairline px-4 py-2 text-xs text-ink-3">
        One run per incident, so these are examples rather than statistics.
      </p>
    </Card>
  );
}

function BaselineResults() {
  const records = (baseline as { records: BaselineRecord[] }).records;
  const conditions = ["normal", "tool_faults"];
  const titles = new Map(listScenarios().map((s) => [s.id, s.alert.name]));
  const scenarios = [...new Set(records.map((r) => r.scenario))];
  const solved = (c: string) => records.filter((r) => r.condition === c && r.score.solved).length;
  return (
    <Card className="mt-4 overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b hairline px-4 py-2 text-sm font-medium">
        Rule-based baseline (no AI)
        <Badge tone="neutral">
          normal {solved("normal")}/{scenarios.length}
        </Badge>
        <Badge tone="neutral">
          tool faults {solved("tool_faults")}/{scenarios.length}
        </Badge>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-left text-sm">
          <thead className="text-xs text-ink-3">
            <tr>
              <th className="px-4 py-2 font-medium">Incident</th>
              {conditions.map((c) => (
                <th key={c} className="px-2 py-2 font-medium">
                  Solved ({c.replace("_", " ")})
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {scenarios.map((s) => (
              <tr key={s} className="border-t hairline">
                <td className="px-4 py-1.5 font-mono text-xs">{titles.get(s) ?? s}</td>
                {conditions.map((c) => {
                  const r = records.find((x) => x.scenario === s && x.condition === c);
                  return (
                    <td key={c} className="px-2 py-1.5">
                      {r ? <Check ok={r.score.solved} /> : "–"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="border-t hairline px-4 py-2 text-xs text-ink-3">
        From <Mono>evals/results/2026-11-23-baseline.json</Mono>. "Tool faults" makes 20% of tool
        calls fail transiently. The baseline uses fixed rules over the same tools: it shows what the
        tools give a non-AI investigator and falls for several red herrings.
      </p>
    </Card>
  );
}
