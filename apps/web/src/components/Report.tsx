import type { Finding, InvestigationReport, InvestigationResult } from "@incidentlens/agent";
import { scoreRun } from "@incidentlens/evals";
import { getGroundTruth } from "@incidentlens/scenarios";
import { useMemo, useState } from "react";
import type { DerivedRun } from "../lib/derive.js";
import { Badge, Button, Card, cx, Mono, StatusIcon } from "./ui.js";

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
        <div className="text-xs font-medium uppercase tracking-wide text-ink-3">Root cause</div>
        <div className="mt-1 break-words font-mono text-lg font-semibold text-ink">
          {report.root_cause.component}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge tone="accent">
            {CATEGORY[report.root_cause.category] ?? report.root_cause.category}
          </Badge>
          <Badge tone="neutral">
            trigger: <Mono>{report.root_cause.triggering_change_id ?? "none"}</Mono>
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
        <Section title="Causal chain">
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
        <Section title="Ruled out">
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
          title="Proposed remediation"
          note="Proposals for a human to approve. The agent cannot change the system."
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
        <Section title="Open questions">
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-ink-2">
            {report.open_questions.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ul>
        </Section>
      )}

      <p className="text-xs text-ink-3">
        {verified} of {run.findings.length} recorded findings were verified against the tool output
        they quote. The harness rejects reports that cite unverified findings or change ids no tool
        returned.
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
      <h3 className="text-xs font-medium uppercase tracking-wide text-ink-3">{title}</h3>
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

/** Compares the finished run with the scenario's ground truth, on request. */
export function KnownAnswer({ scenario, run }: { scenario: string; run: DerivedRun }) {
  const [open, setOpen] = useState(false);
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
  if (!open) {
    return (
      <Button onClick={() => setOpen(true)} className="w-full">
        Compare with the known answer
      </Button>
    );
  }
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Known answer</h3>
        <Badge tone={score.solved ? "good" : "warning"}>
          {score.solved ? "solved" : score.completed ? "not solved" : "no report"}
        </Badge>
      </div>
      <p className="mt-1 text-xs text-ink-3">
        Part of the scenario definition. The agent never sees it; it is used only for this
        comparison and the evaluations.
      </p>
      <p className="mt-3 text-sm">
        <span className="font-mono font-semibold">{truth.component}</span>
        <span className="text-ink-2">: {truth.description}</span>
      </p>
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
    </Card>
  );
}
