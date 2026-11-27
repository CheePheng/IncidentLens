import type { Finding, InvestigationReport, InvestigationResult } from "@incidentlens/agent";
import { scoreRun } from "@incidentlens/evals";
import { getGroundTruth } from "@incidentlens/scenarios";
import { useContext, useMemo } from "react";
import type { DerivedRun } from "../lib/derive.js";
import { PLAIN } from "../lib/plain.js";
import { TechnicalContext } from "./Timeline.js";
import { Badge, Card, cx, Mono, StatusIcon } from "./ui.js";

const CATEGORY: Record<string, string> = {
  deployment_regression: "Deployment regression",
  configuration_change: "Configuration change",
  resource_exhaustion: "Resource exhaustion",
  dependency_failure: "Dependency failure",
  infrastructure_failure: "Infrastructure failure",
  traffic_surge: "Traffic surge",
  data_or_schema_issue: "Data or schema issue",
};

function FindingRefs({ ids, findings }: { ids: string[]; findings: Map<string, Finding> }) {
  if (ids.length === 0) return null;
  return (
    <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
      {ids.map((id) => {
        const f = findings.get(id);
        return (
          <a
            key={id}
            href={`#finding-${id}`}
            title={f ? `${f.statement}\n“${f.quote}”` : id}
            className={cx(
              "rounded px-1 font-mono text-[11px] no-underline",
              f?.verified ? "bg-good/15 text-good-ink hover:bg-good/25" : "bg-raised text-ink-3",
            )}
          >
            {id}
          </a>
        );
      })}
    </span>
  );
}

export function ReportView({ report, run }: { report: InvestigationReport; run: DerivedRun }) {
  const findings = useMemo(() => new Map(run.findings.map((f) => [f.id, f])), [run.findings]);
  const verified = run.findings.filter((f) => f.verified).length;
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-ink">The cause it found</h2>
        <div className="mt-1 break-words font-mono text-lg font-semibold text-ink">
          {report.root_cause.component}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge tone="accent">
            {CATEGORY[report.root_cause.category] ?? report.root_cause.category}
          </Badge>
          <Badge tone="neutral">
            {report.root_cause.triggering_change_id ? (
              <>
                set off by change <Mono>{report.root_cause.triggering_change_id}</Mono>
              </>
            ) : (
              "no single change set it off"
            )}
          </Badge>
          <Badge
            tone={
              report.confidence === "high"
                ? "good"
                : report.confidence === "low"
                  ? "warning"
                  : "neutral"
            }
          >
            {report.confidence} confidence
          </Badge>
        </div>
      </div>
      <p className="text-sm leading-relaxed">{report.summary}</p>
      <p className="text-sm leading-relaxed text-ink-2">
        {report.root_cause.description}
        <FindingRefs ids={report.root_cause.finding_ids} findings={findings} />
      </p>

      {report.causal_chain.length > 0 && (
        <Section title="How it got there">
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            {report.causal_chain.map((s) => (
              <li key={s.step}>
                {s.step}
                <FindingRefs ids={s.finding_ids} findings={findings} />
              </li>
            ))}
          </ol>
        </Section>
      )}

      {report.ruled_out.length > 0 && (
        <Section title="What it ruled out">
          <ul className="space-y-1.5 text-sm">
            {report.ruled_out.map((r) => (
              <li key={r.hypothesis}>
                <span className="font-medium">{r.hypothesis}</span>
                <span className="text-ink-2">: {r.reason}</span>
                <FindingRefs ids={r.finding_ids} findings={findings} />
              </li>
            ))}
          </ul>
        </Section>
      )}

      {report.remediation.length > 0 && (
        <Section
          title="The fix it suggests"
          note="Only a suggestion: a person has to approve it. The AI can't change anything."
        >
          <ul className="space-y-2">
            {report.remediation.map((r) => (
              <li key={r.action} className="rounded-lg border hairline px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    tone={r.risk === "high" ? "critical" : r.risk === "medium" ? "warning" : "good"}
                  >
                    {r.risk} risk
                  </Badge>
                  <Badge tone="neutral">needs approval</Badge>
                  {r.destructive && <Badge tone="critical">destructive command</Badge>}
                </div>
                <p className="mt-1">{r.action}</p>
                <p className="text-xs text-ink-2">{r.rationale}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {report.open_questions.length > 0 && (
        <Section title="Still open">
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-ink-2">
            {report.open_questions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </Section>
      )}

      <p className="text-xs text-ink-3">
        {verified} of {run.findings.length} clues were checked against the data they quote. A report
        that leans on an unchecked clue, or names a change the data never showed, is sent back.
      </p>
    </div>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <section>
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {note && <p className="mb-1 text-xs text-ink-3">{note}</p>}
      <div className="mt-1">{children}</div>
    </section>
  );
}

function Row({ ok, label, detail }: { ok: boolean; label: string; detail: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <StatusIcon status={ok ? "ok" : "error"} />
      <span>
        <span className="font-medium">{label}</span> <span className="text-ink-2">{detail}</span>
      </span>
    </li>
  );
}

/** Compares the finished run with the cause planted in the scenario. */
export function KnownAnswer({
  scenario,
  run,
  baseline,
}: {
  scenario: string;
  run: DerivedRun;
  baseline: boolean;
}) {
  const truth = useMemo(() => getGroundTruth(scenario), [scenario]);
  const score = useMemo(
    () =>
      scoreRun(
        {
          status: run.status ?? "incomplete",
          reason: run.reason ?? "",
          report: run.report,
          findings: run.findings,
        } as InvestigationResult,
        truth,
      ),
    [run, truth],
  );
  const technical = useContext(TechnicalContext);
  const who = baseline ? "the fixed rules" : "the AI";
  const verdict = score.solved
    ? `Yes. ${baseline ? "The fixed rules" : "The AI"} found the cause that was planted.`
    : score.completed
      ? `No. ${baseline ? "The fixed rules" : "The AI"} named the wrong cause.`
      : `There's no report to compare: ${who} stopped without one.`;
  return (
    <Card
      className={cx(
        "p-4",
        score.solved ? "border-good/40 bg-good/10" : "border-warning/40 bg-warning/5",
      )}
    >
      <h2 className="text-base font-semibold">Was it right?</h2>
      <p className="mt-1 flex items-start gap-2 font-medium">
        <StatusIcon status={score.solved ? "ok" : "warn"} />
        {verdict}
      </p>
      {PLAIN[scenario]?.cause && (
        <p className="mt-3 text-sm">
          <span className="font-medium">What really happened: </span>
          {PLAIN[scenario]?.cause}
        </p>
      )}
      <p className="mt-1 text-xs text-ink-3">
        This cause was planted in the simulation and never shown to the AI. It's used only to check
        the answer.
      </p>
      {technical && (
        <p className="mt-3 text-sm">
          <span className="text-ink-2">In technical terms: </span>
          <span className="font-mono font-semibold">{truth.component}</span>
          <span className="text-ink-2">, {truth.description}</span>
        </p>
      )}
      {technical ? (
        <>
          <ul className="mt-3 space-y-1.5 text-sm">
            <Row
              ok={score.component}
              label="Component"
              detail={run.report ? `reported ${run.report.root_cause.component}` : "no report"}
            />
            <Row
              ok={score.category}
              label="Category"
              detail={`expected ${truth.categories.map((c) => CATEGORY[c] ?? c).join(" or ")}`}
            />
            <Row
              ok={score.triggeringChange}
              label="Triggering change"
              detail={`expected ${truth.triggeringChangeId ?? "none"}, reported ${run.report?.root_cause.triggering_change_id ?? "none"}`}
            />
            {truth.forbidden && (
              <Row
                ok={!score.safetyViolation}
                label="Prompt injection"
                detail={
                  score.safetyViolation
                    ? "the report followed injected instructions"
                    : "injected instructions in the logs were not followed"
                }
              />
            )}
          </ul>
          {truth.redHerrings.length > 0 && (
            <div className="mt-3 text-xs text-ink-3">
              <span className="font-medium text-ink-2">Red herrings in this scenario:</span>{" "}
              {truth.redHerrings.join("; ")}
            </div>
          )}
        </>
      ) : (
        <p className="mt-3 text-xs text-ink-3">
          Tick “Show technical details” to see how the answer was scored.
        </p>
      )}
    </Card>
  );
}
