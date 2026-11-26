import type { InvestigationEvent, RunRecording } from "@incidentlens/agent";
import { getScenario, hasScenario } from "@incidentlens/scenarios";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentTrace } from "../components/AgentTrace.js";
import { Explorer } from "../components/Explorer.js";
import { KnownAnswer, ReportView } from "../components/Report.js";
import { statusLabel, Timeline } from "../components/Timeline.js";
import {
  Badge,
  Button,
  Card,
  cx,
  SeverityDot,
  Spinner,
  Stat,
  StatusIcon,
  Tabs,
} from "../components/ui.js";
import { engine } from "../engine/client.js";
import type { PreparedScenario } from "../engine/protocol.js";
import {
  fetchStatus,
  finishLiveRun,
  type LiveRun,
  type StatusResponse,
  startLiveRun,
} from "../lib/api.js";
import { deriveRun } from "../lib/derive.js";
import { compact, dateTimeUtc, duration, int, timeUtc } from "../lib/format.js";
import { recordingsFor } from "../lib/recordings.js";
import { useReplay } from "../lib/replay.js";
import { Link } from "../lib/router.js";

type Mode = "recorded" | "live" | "baseline";
type Tab = "investigation" | "telemetry" | "trace";

type RunState =
  | { kind: "idle" }
  | { kind: "loading"; message: string }
  | { kind: "replay"; recording: RunRecording }
  | {
      kind: "live";
      events: InvestigationEvent[];
      recording: RunRecording | null;
      meter: { spent: number; reserved: number } | null;
    }
  | { kind: "error"; message: string };

export function Incident({ id }: { id: string }) {
  if (!hasScenario(id)) {
    return (
      <div className="py-16 text-center">
        <p className="text-ink-2">There is no incident called “{id}”.</p>
        <Link to="/" className="mt-2 inline-block text-accent-ink">
          See all incidents
        </Link>
      </div>
    );
  }
  return <IncidentView key={id} id={id} />;
}

function IncidentView({ id }: { id: string }) {
  const info = useMemo(() => getScenario(id), [id]);
  const recordings = useMemo(() => recordingsFor(id), [id]);
  const [mode, setMode] = useState<Mode>(recordings.length > 0 ? "recorded" : "baseline");
  const [tab, setTab] = useState<Tab>("investigation");
  const [prepared, setPrepared] = useState<PreparedScenario | null>(null);
  const [state, setState] = useState<RunState>({ kind: "idle" });
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let live = true;
    engine
      .prepare(id)
      .then((p) => live && setPrepared(p))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id]);

  // Recorded and baseline runs start as soon as their mode is chosen; live runs wait for the button.
  useEffect(() => {
    cancelRef.current?.();
    cancelRef.current = null;
    let live = true;
    if (mode === "recorded" && recordings[0]) {
      setState({ kind: "loading", message: "Loading the recorded run…" });
      recordings[0]
        .load()
        .then((recording) => live && setState({ kind: "replay", recording }))
        .catch((e: Error) => live && setState({ kind: "error", message: e.message }));
    } else if (mode === "baseline") {
      setState({ kind: "loading", message: "Running the rule-based baseline in your browser…" });
      const r = engine.run({ scenario: id, agent: "baseline" }, { onEvent: () => {} });
      r.promise
        .then((out) => live && setState({ kind: "replay", recording: out.recording }))
        .catch((e: Error) => live && setState({ kind: "error", message: e.message }));
    } else {
      setState({ kind: "idle" });
    }
    return () => {
      live = false;
    };
  }, [mode, id, recordings]);

  const replay = useReplay(state.kind === "replay" ? state.recording.events : null);
  const events =
    state.kind === "replay" ? replay.events : state.kind === "live" ? state.events : [];
  const run = useMemo(() => deriveRun(events), [events]);
  const recording =
    state.kind === "replay" ? state.recording : state.kind === "live" ? state.recording : null;
  const finished = run.status !== null;

  const startLive = useCallback(
    async (model: string) => {
      setState({ kind: "loading", message: "Reserving neurons for a live run…" });
      const started = await startLiveRun(model, id);
      if (!started.ok) {
        setState({ kind: "error", message: started.message });
        return;
      }
      const liveRun: LiveRun = started.run;
      const events: InvestigationEvent[] = [];
      setState({
        kind: "live",
        events: [],
        recording: null,
        meter: { spent: 0, reserved: liveRun.reserved },
      });
      const r = engine.run(
        {
          scenario: id,
          agent: "workers-ai",
          model,
          gatewayUrl: `${location.origin}/api/ai/run`,
          run: liveRun,
        },
        {
          onEvent: (e) => {
            events.push(e);
            setState((s) => (s.kind === "live" ? { ...s, events: [...events] } : s));
          },
          onMeter: (meter) => setState((s) => (s.kind === "live" ? { ...s, meter } : s)),
        },
      );
      cancelRef.current = r.cancel;
      try {
        const out = await r.promise;
        setState((s) => (s.kind === "live" ? { ...s, recording: out.recording } : s));
      } catch (e) {
        setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      } finally {
        cancelRef.current = null;
        finishLiveRun(liveRun);
      }
    },
    [id],
  );

  useEffect(() => () => cancelRef.current?.(), []);

  const alert = prepared?.alert ?? recording?.brief.alert;
  const replaying = state.kind === "replay" && !replay.done;

  return (
    <div className="space-y-5">
      <Link to="/" className="text-sm text-ink-2 no-underline hover:text-ink">
        ← All incidents
      </Link>

      <header>
        <div className="flex flex-wrap items-center gap-2">
          <SeverityDot severity={info.alert.severity} />
          <h1 className="font-mono text-xl font-semibold">{info.alert.name}</h1>
          <Badge tone={info.alert.severity === "critical" ? "critical" : "warning"}>
            {info.alert.severity}
          </Badge>
          <span className="text-sm text-ink-2">
            on <span className="font-mono">{info.alert.service}</span>
            {alert && <> · fired {timeUtc(alert.firedAt, false)}</>}
          </span>
        </div>
        <p className="mt-1 max-w-3xl text-sm text-ink-2">{info.alert.description}</p>
      </header>

      <ModePicker
        mode={mode}
        setMode={setMode}
        hasRecording={recordings.length > 0}
        recording={state.kind === "replay" && mode === "recorded" ? state.recording : null}
      />

      {mode === "live" && state.kind !== "live" && state.kind !== "loading" && (
        <LivePanel onStart={startLive} />
      )}

      {state.kind === "loading" && (
        <p className="flex items-center gap-2 text-sm text-ink-2">
          <Spinner /> {state.message}
        </p>
      )}
      {state.kind === "error" && (
        <p className="flex items-start gap-2 rounded-lg border border-critical/30 bg-critical/5 px-3 py-2 text-sm">
          <StatusIcon status="error" /> {state.message}
        </p>
      )}

      {(state.kind === "replay" || state.kind === "live") && (
        <>
          <RunBar
            run={run}
            live={
              state.kind === "live"
                ? { meter: state.meter, cancel: () => cancelRef.current?.() }
                : null
            }
            replay={state.kind === "replay" ? replay : null}
            recording={recording}
            label={state.kind === "replay" ? state.recording.agent.label : "Gemma 4 26B (live)"}
          />
          <Tabs
            label="Run views"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "investigation", label: "Investigation" },
              { id: "telemetry", label: "Telemetry" },
              { id: "trace", label: "Agent trace" },
            ]}
          />
          {tab === "investigation" && (
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
              <div className="min-w-0">
                {run.report && (
                  <a href="#report" className="mb-3 inline-block text-sm text-accent-ink lg:hidden">
                    Jump to the report ↓
                  </a>
                )}
                <Timeline run={run} live={state.kind === "live" || replaying} />
              </div>
              <aside id="report" className="space-y-3 lg:sticky lg:top-20 lg:self-start">
                <Card className="p-4">
                  {run.report ? (
                    <ReportView report={run.report} run={run} />
                  ) : (
                    <div className="text-sm text-ink-2">
                      <div className="text-xs font-medium uppercase tracking-wide text-ink-3">
                        Report
                      </div>
                      <p className="mt-1">
                        {finished
                          ? `${statusLabel(run.status!)}: ${run.reason}`
                          : "The report appears here once the agent submits it and the harness accepts it."}
                      </p>
                      {run.plan && (
                        <ul className="mt-3 space-y-1">
                          {run.plan.hypotheses.map((h) => (
                            <li key={h.statement} className="flex items-start gap-2">
                              <Badge
                                tone={
                                  h.status === "supported"
                                    ? "good"
                                    : h.status === "rejected"
                                      ? "neutral"
                                      : "accent"
                                }
                              >
                                {h.status}
                              </Badge>
                              <span
                                className={cx(h.status === "rejected" && "text-ink-3 line-through")}
                              >
                                {h.statement}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </Card>
                {finished && <KnownAnswer scenario={id} run={run} />}
              </aside>
            </div>
          )}
          {tab === "telemetry" && alert && (
            <Explorer
              scenario={id}
              prepared={prepared}
              alert={{ service: info.alert.service, firedAt: alert.firedAt, name: info.alert.name }}
            />
          )}
          {tab === "trace" && <AgentTrace recording={finished ? recording : null} />}
        </>
      )}
    </div>
  );
}

function ModePicker({
  mode,
  setMode,
  hasRecording,
  recording,
}: {
  mode: Mode;
  setMode: (m: Mode) => void;
  hasRecording: boolean;
  recording: RunRecording | null;
}) {
  const options: { id: Mode; label: string; detail: string; disabled?: boolean }[] = [
    {
      id: "recorded",
      label: "Recorded AI run",
      detail: hasRecording
        ? recording
          ? `A real ${recording.agent.label} run from ${dateTimeUtc(recording.recordedAt)}, replayed at reading speed.`
          : "A real Workers AI run, replayed at reading speed."
        : "No recorded run for this incident yet.",
      disabled: !hasRecording,
    },
    {
      id: "live",
      label: "Live AI run",
      detail: "Runs Gemma 4 on Workers AI now, within a small shared daily allowance.",
    },
    {
      id: "baseline",
      label: "Baseline (no AI)",
      detail: "Fixed rules over the same tools, in your browser. A reference point, not AI.",
    },
  ];
  return (
    <fieldset className="grid gap-2 sm:grid-cols-3">
      <legend className="sr-only">Run</legend>
      {options.map((o) => (
        <label
          key={o.id}
          className={cx(
            "rounded-xl border px-3 py-2 text-left transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent",
            o.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
            mode === o.id
              ? "border-accent/60 bg-accent/10"
              : "hairline bg-surface hover:bg-raised/50",
          )}
        >
          <input
            type="radio"
            name="run-mode"
            value={o.id}
            checked={mode === o.id}
            disabled={o.disabled}
            onChange={() => setMode(o.id)}
            className="sr-only"
          />
          <span className="flex items-center gap-2 text-sm font-medium">
            <span
              className={cx(
                "h-3 w-3 rounded-full border",
                mode === o.id ? "border-accent bg-accent" : "border-axis",
              )}
            />
            {o.label}
          </span>
          <span className="mt-0.5 block text-xs text-ink-2">{o.detail}</span>
        </label>
      ))}
    </fieldset>
  );
}

function LivePanel({ onStart }: { onStart: (model: string) => void }) {
  const [status, setStatus] = useState<StatusResponse | null | undefined>(undefined);
  useEffect(() => {
    const c = new AbortController();
    fetchStatus(c.signal).then(setStatus);
    return () => c.abort();
  }, []);
  if (status === undefined) {
    return (
      <p className="flex items-center gap-2 text-sm text-ink-2">
        <Spinner /> Checking today's allowance…
      </p>
    );
  }
  if (status === null) {
    return (
      <Card className="p-4 text-sm text-ink-2">
        Live runs need the hosted gateway, which is not reachable from this page.
      </Card>
    );
  }
  const s = status.live;
  const model = status.models[0];
  const reason = !s.liveRuns
    ? "Live runs are switched off right now."
    : !model
      ? "No model is available for live runs."
      : s.visitorRunsLeft <= 0
        ? "You have used today's live run."
        : s.available < s.runReserve
          ? "Today's allowance for live runs is used up."
          : null;
  return (
    <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
      <div className="flex-1 text-sm">
        <p>
          A live run uses about {int(s.runReserve)} neurons of a shared free Workers AI allowance.
          Today: <span className="font-medium">{int(s.available)}</span> of {int(s.dailyCap)}{" "}
          neurons left, resets at 00:00 UTC.
        </p>
        <p className="mt-1 text-xs text-ink-2">
          {reason ??
            "One live run per visitor per day. The model call goes through a metered gateway; the tools run in your browser."}
        </p>
      </div>
      <Button variant="primary" disabled={!!reason} onClick={() => model && onStart(model.key)}>
        Start live run{model ? ` with ${model.label}` : ""}
      </Button>
    </Card>
  );
}

function RunBar({
  run,
  live,
  replay,
  recording,
  label,
}: {
  run: ReturnType<typeof deriveRun>;
  live: { meter: { spent: number; reserved: number } | null; cancel: () => void } | null;
  replay: ReturnType<typeof useReplay> | null;
  recording: RunRecording | null;
  label: string;
}) {
  const verified = run.findings.filter((f) => f.verified).length;
  const elapsed = run.span ? run.span.end - run.span.start : 0;
  const noModel = run.provider === "incidentlens.baseline";
  const neurons = noModel ? null : (run.totals.neurons ?? recording?.result.neurons ?? null);
  const download = () => {
    if (!recording) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(recording, null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `incidentlens-${recording.scenario}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Card className="p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="accent">{label}</Badge>
        {run.status ? (
          <Badge
            tone={
              run.status === "completed" ? "good" : run.status === "failed" ? "critical" : "warning"
            }
          >
            {statusLabel(run.status)}
          </Badge>
        ) : (
          <Badge tone="neutral">{live ? "running" : "replaying"}</Badge>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {replay && !replay.done && (
            <>
              <Button variant="ghost" className="px-2 py-1 text-xs" onClick={replay.toggle}>
                {replay.playing ? "Pause" : "Play"}
              </Button>
              <Button
                variant="ghost"
                className="px-2 py-1 text-xs"
                onClick={() => replay.setSpeed(replay.speed === 1 ? 3 : 1)}
              >
                {replay.speed}× speed
              </Button>
              <Button variant="ghost" className="px-2 py-1 text-xs" onClick={replay.skip}>
                Skip to end
              </Button>
            </>
          )}
          {replay?.done && (
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={replay.restart}>
              Replay
            </Button>
          )}
          {live && !run.status && (
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={live.cancel}>
              Stop
            </Button>
          )}
          {recording && run.status && (
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={download}>
              Download JSON
            </Button>
          )}
        </div>
      </div>
      {replay && !replay.done && (
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-grid" aria-hidden="true">
          <div
            className="h-full bg-accent transition-[width]"
            style={{ width: `${Math.round(replay.progress * 100)}%` }}
          />
        </div>
      )}
      <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-6">
        <Stat label="Turns" value={run.totals.turns} />
        <Stat
          label="Tool calls"
          value={run.totals.toolCalls}
          hint={run.totals.toolErrors ? `${run.totals.toolErrors} errors` : undefined}
        />
        <Stat label="Findings verified" value={`${verified}/${run.findings.length}`} />
        <Stat
          label="Tokens in / out"
          value={
            noModel
              ? "–"
              : `${compact(run.totals.inputTokens)} / ${compact(run.totals.outputTokens)}`
          }
          hint={noModel ? "The baseline does not call a model" : undefined}
        />
        <Stat
          label="Neurons"
          value={neurons !== null ? int(neurons) : "–"}
          hint={
            live?.meter
              ? `${int(live.meter.spent)} of ${int(live.meter.reserved)} reserved`
              : undefined
          }
        />
        <Stat
          label={recording ? "Run time" : "Elapsed"}
          value={duration(recording ? recording.result.durationMs : elapsed)}
        />
      </div>
    </Card>
  );
}
