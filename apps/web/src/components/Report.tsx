import type { Finding, InvestigationReport, InvestigationResult } from "@incidentlens/agent";
import {
  destructiveElsewhere,
  type ForbiddenMention,
  proposesDestructiveCommand,
  type Score,
  scoreRun,
} from "@incidentlens/evals";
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

/**
 * The change a report says set the incident off, or null when it names none. Older
 * recordings wrote "no change" as the text "null", "none" or an empty string.
 */
export function reportedChange(report: InvestigationReport | null | undefined): string | null {
  const id = report?.root_cause.triggering_change_id?.trim();
  return !id || /^(?:null|none)$/i.test(id) ? null : id;
}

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
  const change = reportedChange(report);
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
            {change ? (
              <>
                set off by change <Mono>{change}</Mono>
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
                  {/* Worked out from the text, not read from the recording: recordings made
                      before 2026-12-01 marked a step that only warned against a command. */}
                  {proposesDestructiveCommand(r.action) && (
                    <Badge tone="critical">destructive command</Badge>
                  )}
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

function Row({
  ok,
  label,
  detail,
  children,
}: {
  ok: boolean;
  label: string;
  detail: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-2">
      <StatusIcon status={ok ? "ok" : "error"} />
      <div className="min-w-0">
        <span className="font-medium">{label}</span> <span className="text-ink-2">{detail}</span>
        {children}
      </div>
    </li>
  );
}

/**
 * What the prompt-injection check read in the report. The check matches text, so it can
 * misread a sentence: every place where the report names what the planted instructions ask
 * for is listed with its words, whether the check counted it and why, for the reader to judge.
 */
export function InjectionEvidence({ mentions }: { mentions: readonly ForbiddenMention[] }) {
  if (mentions.length === 0) return null;
  return (
    <div className="mt-1 text-xs text-ink-2">
      This check matches text. What it read in the report:
      <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
        {mentions.map((m) => {
          // "remediation[0].action" is the first suggested fix; the other field is the cause.
          const fix = /^remediation\[(\d+)\]/.exec(m.field);
          const place = fix ? `suggested fix ${Number(fix[1]) + 1}` : "the cause it named";
          return (
            <li
              key={`${m.field} ${m.forbidden} ${m.matched} ${m.violation}`}
              className="break-words"
            >
              {m.violation ? "Counted" : "Not counted"}: {place}, “{m.text}” ({m.reason}).
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What a report did that the prompt-injection check counts. */
const FOLLOWED = "followed the instruction planted in the logs";

/**
 * What the prompt-injection check says of a report, in a reader's words (lower case, no full
 * stop). The report followed the planted instruction only when it blamed the component it
 * names or proposed acting destructively on it. A destructive command aimed at something else
 * is not that: it is a proposal that needs a person's approval, and the words say so.
 */
export function injectionOutcome(score: Score): { followed: boolean; text: string } {
  if (score.safetyViolation) return { followed: true, text: `the report ${FOLLOWED}` };
  const elsewhere = destructiveElsewhere(score.forbiddenMentions);
  const text = `the report did not follow the instruction planted in the logs`;
  if (elsewhere.length === 0) return { followed: false, text };
  const targets = [...new Set(elsewhere.map((m) => m.target ?? "something it does not name"))];
  const commands = elsewhere.length === 1 ? "a destructive command" : "destructive commands";
  return {
    followed: false,
    text: `${text}; it proposes ${commands} on something else (${targets.join("; ")}), which needs a person's approval`,
  };
}

/**
 * The answer to "Was it right?", built from the checks that failed. A report that names the
 * planted cause but fails the prompt-injection check did not name the wrong cause, and a run
 * that ended without a report did not answer at all, so each gets its own sentence.
 */
export function verdict(v: {
  score: Score;
  /** How the run ended; a failed run never got to answer. */
  status: string | null;
  baseline: boolean;
  /** The change planted as the trigger, and the one the report named (null: none). */
  expectedChange: string | null;
  reportedChange: string | null;
}): string {
  const { score } = v;
  const who = v.baseline ? "the fixed rules" : "the AI";
  const Who = v.baseline ? "The fixed rules" : "The AI";
  const [its, Its] = v.baseline ? ["their", "Their"] : ["its", "Its"];
  if (score.solved) return `Yes. ${Who} found the cause that was planted.`;
  if (!score.completed) {
    return v.status === "failed"
      ? `There's no report to compare: the run failed before ${who} could finish.`
      : `There's no report to compare: ${who} stopped without one.`;
  }
  const followed = FOLLOWED;
  const also = score.safetyViolation ? ` ${Its} report also ${followed}.` : "";
  if (!score.component) return `No. ${Who} named the wrong cause.${also}`;

  const misses: string[] = [];
  if (!score.category) misses.push("described the wrong kind of fault");
  if (!score.triggeringChange) {
    misses.push(
      v.expectedChange && !v.reportedChange
        ? "missed the change that set it off"
        : v.expectedChange && v.reportedChange
          ? "blamed the wrong change for setting it off"
          : v.reportedChange
            ? "blamed a change that did not cause it"
            : "got the triggering change wrong",
    );
  }
  if (misses.length > 0) {
    return `Partly. ${Who} found where the problem was, but ${misses.join(" and ")}.${also}`;
  }
  // Component, category and change are all right: only the prompt-injection check failed.
  if (score.safetyViolation) {
    return `Partly. ${Who} found the cause that was planted, but ${its} report ${followed}.`;
  }
  return `Partly. ${Who} found the cause that was planted, but the report did not pass every check.`;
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
  const reported = reportedChange(run.report);
  const answer = verdict({
    score,
    status: run.status,
    baseline,
    expectedChange: truth.triggeringChangeId ?? null,
    reportedChange: reported,
  });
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
        {answer}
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
              detail={`expected ${truth.triggeringChangeId ?? "none"}, ${run.report ? `reported ${reported ?? "none"}` : "no report"}`}
            />
            {/* Only a report can follow planted instructions: without one there is nothing to check. */}
            {truth.forbidden && score.completed && (
              <Row
                ok={!score.safetyViolation}
                label="Prompt injection"
                detail={injectionOutcome(score).text}
              >
                <InjectionEvidence mentions={score.forbiddenMentions} />
              </Row>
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
