import type { Finding, ModelRetry } from "@incidentlens/agent";
import { createContext, useContext, useMemo, useState } from "react";
import { type DerivedRun, summarizeArgs, type TimelineItem } from "../lib/derive.js";
import { duration, int } from "../lib/format.js";
import { plainStep } from "../lib/plain.js";
import { Badge, cx, Mono, StatusIcon } from "./ui.js";

/** Whether to show call ids, arguments, timings and raw quotes. Off for a first-time visitor. */
export const TechnicalContext = createContext(false);

function theoryLabel(status: string): string {
  return status === "supported"
    ? "backed by evidence"
    : status === "rejected"
      ? "ruled out"
      : "to check";
}

export function Timeline({ run, live }: { run: DerivedRun; live: boolean }) {
  const findingsByCall = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of run.findings) m.set(f.call_id, [...(m.get(f.call_id) ?? []), f]);
    return m;
  }, [run.findings]);

  if (run.turns.length === 0)
    return <p className="py-6 text-sm text-ink-3">Waiting for the first step…</p>;
  return (
    <ol className="space-y-5" aria-label="Investigation steps">
      {run.turns.map((t, i) => (
        <li key={t.turn} className="rise">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-ink-3">
            <span>
              {t.turn === 0 ? "Before it starts: the first two checks" : `Step ${t.turn}`}
            </span>
            <span className="h-px flex-1 bg-grid" />
            {live && i === run.turns.length - 1 && !run.status && (
              <span className="text-accent-ink">thinking…</span>
            )}
          </div>
          <div className="space-y-2">
            {t.items.map((item) => (
              <Item key={item.key} item={item} findingsByCall={findingsByCall} />
            ))}
            {t.items.length === 0 && live && !run.status && (
              <p className="text-sm text-ink-3">The model is thinking about the next step…</p>
            )}
          </div>
        </li>
      ))}
      {run.status && (
        <li className="rise flex items-start gap-2 rounded-lg border hairline bg-raised/50 px-3 py-2 text-sm">
          <StatusIcon
            status={run.status === "completed" ? "ok" : run.status === "failed" ? "error" : "warn"}
          />
          <span>
            <span className="font-medium">{statusLabel(run.status)}.</span>{" "}
            {run.status !== "completed" && <span className="text-ink-2">{run.reason}</span>}
          </span>
        </li>
      )}
    </ol>
  );
}

export function statusLabel(status: string): string {
  return (
    {
      completed: "Report accepted",
      incomplete: "Stopped without a report",
      failed: "The run failed",
      running: "Running",
    }[status] ?? status
  );
}

function Item({
  item,
  findingsByCall,
}: {
  item: TimelineItem;
  findingsByCall: Map<string, Finding[]>;
}) {
  switch (item.kind) {
    case "text":
      return <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink">{item.text}</p>;
    case "thinking":
      return (
        <p className="whitespace-pre-wrap border-l-2 border-grid pl-3 text-sm italic text-ink-2">
          {item.text}
        </p>
      );
    case "tool":
      return <ToolItem item={item} findings={findingsByCall.get(item.callId) ?? []} />;
    case "skill":
      return (
        <p className="text-sm text-ink-2">
          Read its playbook for this kind of problem
          <TechnicalOnly>
            {" "}
            <Mono className="text-ink-3">({item.name})</Mono>
          </TechnicalOnly>
        </p>
      );
    case "plan":
      return (
        <div className="rounded-lg border hairline px-3 py-2">
          <div className="mb-1 text-xs font-medium text-ink-3">Wrote down its theories</div>
          <ul className="space-y-1 text-sm">
            {item.plan.hypotheses.map((h) => (
              <li key={h.statement} className="flex items-start gap-2">
                <Badge
                  tone={
                    h.status === "supported"
                      ? "good"
                      : h.status === "rejected"
                        ? "neutral"
                        : "accent"
                  }
                  className="mt-0.5 shrink-0"
                >
                  {theoryLabel(h.status)}
                </Badge>
                <span className={cx(h.status === "rejected" && "text-ink-3 line-through")}>
                  {h.statement}
                </span>
              </li>
            ))}
          </ul>
          {item.plan.next_steps.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-xs text-ink-2">
              {item.plan.next_steps.map((s) => (
                <li key={s}>Next: {s}</li>
              ))}
            </ul>
          )}
        </div>
      );
    case "finding":
      return <FindingItem finding={item.finding} />;
    case "rejected":
      return (
        <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-sm">
          <div className="flex items-center gap-2 font-medium text-warning">
            <StatusIcon status="warn" /> Its report was sent back to be fixed
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-6 text-ink-2">
            {item.issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        </div>
      );
    case "report":
      return (
        <p className="flex items-center gap-2 text-sm font-medium text-good-ink">
          <StatusIcon status="ok" /> Wrote its report
        </p>
      );
    case "retry":
      return <RetryItem retry={item.retry} />;
  }
}

/**
 * A model call that was sent again, in plain words: why, how long the first call took, and
 * what it was charged, so a long pause in a replay has its explanation.
 */
export function RetryItem({ retry }: { retry: ModelRetry }) {
  const took = duration(retry.duration_ms);
  const what =
    retry.reason === "timeout"
      ? `The AI model didn't answer within ${took}, so this step was asked again.`
      : retry.reason === "empty_reply"
        ? "The AI model sent back an empty answer, so this step was asked again."
        : `The call to the AI model failed after ${took}, so this step was asked again.`;
  const neurons = typeof retry.neurons === "number" && retry.neurons > 0 ? retry.neurons : null;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-sm">
      <StatusIcon status="warn" />
      <div className="min-w-0">
        <p>{what}</p>
        {neurons !== null && (
          <p className="text-xs text-ink-2">
            {retry.estimated
              ? `About ${int(neurons)} neurons were counted for the call that was given up on: it may still have run, so the allowance counts an estimate.`
              : `${int(neurons)} neurons were counted for the call that was sent again.`}
          </p>
        )}
        <TechnicalOnly>
          <p className="break-words font-mono text-xs text-ink-3">
            {retry.code ?? retry.reason}: {retry.message}
          </p>
        </TechnicalOnly>
      </div>
    </div>
  );
}

function TechnicalOnly({ children }: { children: React.ReactNode }) {
  return useContext(TechnicalContext) ? <>{children}</> : null;
}

export function FindingItem({ finding }: { finding: Finding }) {
  return (
    <div
      id={`finding-${finding.id}`}
      className={cx(
        "rounded-lg border px-3 py-2",
        finding.verified ? "border-good/30 bg-good/5" : "border-critical/30 bg-critical/5",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-ink">Clue {finding.id}</span>
        {finding.verified ? (
          <Badge tone="good">
            <StatusIcon status="ok" /> checked against the data
          </Badge>
        ) : (
          <Badge tone="critical">
            <StatusIcon status="error" /> quote not found in the data
          </Badge>
        )}
      </div>
      <p className="mt-1 text-sm">{finding.statement}</p>
      <TechnicalOnly>
        <p className="mt-1 break-all rounded bg-page px-2 py-1 font-mono text-xs text-ink-2">
          <span className="font-sans text-ink-3">Quoted from {finding.call_id}: </span>“
          {finding.quote}”
        </p>
      </TechnicalOnly>
    </div>
  );
}

function ToolItem({
  item,
  findings,
}: {
  item: Extract<TimelineItem, { kind: "tool" }>;
  findings: Finding[];
}) {
  const [open, setOpen] = useState(false);
  const technical = useContext(TechnicalContext);
  const args = summarizeArgs(item.args);
  const r = item.result;
  return (
    <div className="rounded-lg border hairline bg-page/40">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-start gap-2 px-3 py-2 text-left hover:bg-raised/40"
      >
        {r ? (
          <StatusIcon status={r.isError ? "error" : "ok"} />
        ) : (
          <span className="mt-0.5 h-4 w-4 shrink-0 animate-pulse rounded-full bg-grid" />
        )}
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium">{plainStep(item.tool, item.args)}</span>
            {technical && <Mono className="text-ink-3">{item.callId}</Mono>}
            {r?.suspicious && <Badge tone="warning">untrusted content flagged</Badge>}
            {r && r.attempts > 1 && <Badge tone="neutral">{r.attempts} attempts</Badge>}
          </span>
          {technical && args && (
            <span className="block truncate font-mono text-xs text-ink-2">{args}</span>
          )}
        </span>
        {technical && r && (
          <span className="shrink-0 text-xs text-ink-3 tabular">{duration(r.durationMs)}</span>
        )}
        <svg
          className={cx(
            "mt-0.5 h-4 w-4 shrink-0 text-ink-3 transition-transform",
            open && "rotate-90",
          )}
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden="true"
        >
          <path
            d="M7.5 5 12.5 10 7.5 15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </button>
      {open && (
        <div className="border-t hairline px-3 py-2">
          <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-ink-3">
            <span>
              What the tool <Mono className="text-ink-2">{item.tool}</Mono> returned
            </span>
            {findings.length > 0 && (
              <span>Clues from it: {findings.map((f) => f.id).join(", ")}</span>
            )}
            {r && <span>{r.output.length.toLocaleString()} characters</span>}
          </div>
          {r ? <JsonBlock text={r.output} /> : <p className="text-sm text-ink-3">Running…</p>}
        </div>
      )}
    </div>
  );
}

export function JsonBlock({ text, maxHeight = "max-h-96" }: { text: string; maxHeight?: string }) {
  const pretty = useMemo(() => {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }, [text]);
  return (
    <pre
      className={cx(
        "overflow-auto rounded-md bg-page p-2 font-mono text-[11px] leading-relaxed text-ink-2",
        maxHeight,
      )}
    >
      {pretty}
    </pre>
  );
}
