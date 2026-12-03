import type { InvestigationEvent, RunRecording } from "@incidentlens/agent";
import { getScenario, hasScenario } from "@incidentlens/scenarios";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentTrace } from "../components/AgentTrace.js";
import { Explorer } from "../components/Explorer.js";
import { KnownAnswer, ReportView } from "../components/Report.js";
import { statusLabel, TechnicalContext, Timeline } from "../components/Timeline.js";
import {
  Badge,
  Button,
  Card,
  cx,
  SeverityDot,
  Spinner,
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
import { PLAIN, plainTitle } from "../lib/plain.js";
import { harnessVersion, recordingsFor } from "../lib/recordings.js";
import { useReplay } from "../lib/replay.js";
import { Link } from "../lib/router.js";

/** "none": nothing chosen yet (an incident without a recording). */
type Mode = "recorded" | "live" | "baseline" | "none";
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
  const [mode, setMode] = useState<Mode>(recordings.length > 0 ? "recorded" : "none");
  const [tab, setTab] = useState<Tab>("investigation");
  const [technical, setTechnical] = useState(false);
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
      setState({ kind: "loading", message: "Running the fixed rules in your browser…" });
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
      setState({ kind: "loading", message: "Reserving part of today's free AI allowance…" });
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
  const baseline = run.provider === "incidentlens.baseline";
  const showRun = state.kind === "replay" || state.kind === "live";

  return (
    <div className="space-y-6">
      <Link to="/" className="text-sm text-ink-2 no-underline hover:text-ink">
        ← All incidents
      </Link>

      <header className="max-w-3xl">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {plainTitle(id, info.title)}
        </h1>
        <p className="mt-2 text-ink-2">{PLAIN[id]?.what ?? info.alert.description}</p>
        <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
          <SeverityDot severity={info.alert.severity} />
          <span>
            {alert
              ? `The alarm went off at ${timeUtc(alert.firedAt, false)}.`
              : "An alarm went off."}
          </span>
          {technical && (
            <span>
              Alert <span className="font-mono text-ink-2">{info.alert.name}</span> on{" "}
              <span className="font-mono">{info.alert.service}</span>: {info.alert.description}
            </span>
          )}
        </p>
      </header>

      <Watching
        mode={mode}
        setMode={setMode}
        state={state}
        hasRecording={recordings.length > 0}
        baseline={baseline}
        replay={state.kind === "replay" ? replay : null}
        onStartLive={startLive}
        onStop={() => cancelRef.current?.()}
        running={!finished}
      />

      {showRun && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <Tabs
              label="Views"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: "investigation", label: "Investigation" },
                { id: "telemetry", label: "The data it searched" },
                { id: "trace", label: "Behind the scenes" },
              ]}
            />
            <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-2">
              <input
                type="checkbox"
                checked={technical}
                onChange={(e) => setTechnical(e.target.checked)}
              />
              Show technical details
            </label>
          </div>
          {tab === "investigation" && (
            <TechnicalContext.Provider value={technical}>
              <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_400px]">
                <div className="min-w-0">
                  {run.report && (
                    <a
                      href="#answer"
                      className="mb-3 inline-block text-sm text-accent-ink lg:hidden"
                    >
                      Jump to the answer ↓
                    </a>
                  )}
                  <Timeline run={run} live={state.kind === "live" || replaying} />
                </div>
                <aside id="answer" className="space-y-3 lg:sticky lg:top-20 lg:self-start">
                  {finished && <KnownAnswer scenario={id} run={run} baseline={baseline} />}
                  <Card className="p-4">
                    {run.report ? (
                      <ReportView report={run.report} run={run} />
                    ) : (
                      <div className="text-sm text-ink-2">
                        <h2 className="text-base font-semibold text-ink">
                          {baseline ? "What the fixed rules concluded" : "The AI's answer"}
                        </h2>
                        <p className="mt-1">
                          {finished
                            ? `${statusLabel(run.status!)}: ${run.reason}`
                            : "It appears here once the investigation submits a report and the report passes the checks."}
                        </p>
                        {run.plan && (
                          <>
                            <h3 className="mt-3 text-sm font-semibold text-ink">
                              Its theories so far
                            </h3>
                            <ul className="mt-1 space-y-1">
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
                                    className="mt-0.5 shrink-0"
                                  >
                                    {theory(h.status)}
                                  </Badge>
                                  <span
                                    className={cx(
                                      h.status === "rejected" && "text-ink-3 line-through",
                                    )}
                                  >
                                    {h.statement}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                      </div>
                    )}
                  </Card>
                  <RunDetails run={run} recording={recording} baseline={baseline} state={state} />
                </aside>
              </div>
            </TechnicalContext.Provider>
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

function theory(status: string): string {
  return status === "supported"
    ? "backed by evidence"
    : status === "rejected"
      ? "ruled out"
      : "to check";
}

/** What is on screen and how to control it, in plain words. */
function Watching({
  mode,
  setMode,
  state,
  hasRecording,
  baseline,
  replay,
  onStartLive,
  onStop,
  running,
}: {
  mode: Mode;
  setMode: (m: Mode) => void;
  state: RunState;
  hasRecording: boolean;
  baseline: boolean;
  replay: ReturnType<typeof useReplay> | null;
  onStartLive: (model: string) => void;
  onStop: () => void;
  running: boolean;
}) {
  const recording = state.kind === "replay" ? state.recording : null;
  const others = (
    <div className="mt-3 flex flex-wrap gap-2 border-t hairline pt-3 text-sm">
      {mode !== "recorded" && hasRecording && (
        <Button onClick={() => setMode("recorded")}>Watch the recorded AI run</Button>
      )}
      {mode !== "live" && <Button onClick={() => setMode("live")}>Run the AI live</Button>}
      {mode !== "baseline" && (
        <Button variant="ghost" onClick={() => setMode("baseline")}>
          Compare: fixed rules, no AI
        </Button>
      )}
    </div>
  );

  let title: string;
  let body: React.ReactNode;
  if (mode === "none") {
    title = "No recorded AI run for this incident yet";
    body =
      "New runs are recorded every day. Until then you can run the AI live now, or see what a fixed set of rules finds with the same tools.";
  } else if (mode === "live" && state.kind !== "live") {
    title = "Run the AI live";
    body = null;
  } else if (state.kind === "live") {
    title = running ? "The AI is investigating now" : "Live run finished";
    body =
      "Gemma 4 is choosing every step on Cloudflare Workers AI right now. The tools run in your browser over the simulated shop's data.";
  } else if (baseline) {
    title = "Fixed rules, not AI";
    body =
      "A short script that always takes the same steps with the same tools. It's here to show what the AI adds.";
  } else {
    title = "A recorded run of the AI";
    body = (
      <>
        A real run of Gemma 4, an open AI model
        {recording ? `, recorded ${dateTimeUtc(recording.recordedAt)}` : ""}, replayed at reading
        speed. It can read the shop's logs, measurements and change history, but it can't change
        anything.
      </>
    );
  }

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{title}</h2>
          {body && <p className="mt-1 max-w-3xl text-sm text-ink-2">{body}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {replay && !replay.done && (
            <>
              <Button variant="ghost" onClick={replay.toggle}>
                {replay.playing ? "Pause" : "Play"}
              </Button>
              <Button variant="ghost" onClick={() => replay.setSpeed(replay.speed === 1 ? 3 : 1)}>
                {replay.speed}× speed
              </Button>
              <Button variant="primary" onClick={replay.skip}>
                Skip to end
              </Button>
            </>
          )}
          {replay?.done && (
            <Button variant="ghost" onClick={replay.restart}>
              Replay
            </Button>
          )}
          {state.kind === "live" && running && (
            <Button variant="ghost" onClick={onStop}>
              Stop
            </Button>
          )}
        </div>
      </div>
      {replay && !replay.done && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-grid" aria-hidden="true">
          <div
            className="h-full bg-accent transition-[width]"
            style={{ width: `${Math.round(replay.progress * 100)}%` }}
          />
        </div>
      )}
      {state.kind === "loading" && (
        <p className="mt-3 flex items-center gap-2 text-sm text-ink-2">
          <Spinner /> {state.message}
        </p>
      )}
      {state.kind === "error" && (
        <p className="mt-3 flex items-start gap-2 rounded-lg border border-critical/30 bg-critical/5 px-3 py-2 text-sm">
          <StatusIcon status="error" /> {state.message}
        </p>
      )}
      {mode === "live" && state.kind !== "live" && state.kind !== "loading" && (
        <LivePanel onStart={onStartLive} />
      )}
      {(mode === "none" || state.kind === "replay" || (state.kind === "live" && !running)) &&
        others}
      {mode === "live" && state.kind !== "live" && others}
    </Card>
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
      <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
        <Spinner /> Checking today's free allowance…
      </p>
    );
  }
  if (status === null) {
    return (
      <p className="mt-2 text-sm text-ink-2">
        Live runs need the hosted server, which this page can't reach.
      </p>
    );
  }
  const s = status.live;
  const model = status.models[0];
  const reason = !s.liveRuns
    ? "Live runs are switched off right now."
    : !model
      ? "No model is available for live runs."
      : s.visitorRunsLeft <= 0
        ? "You've used today's live run. The recorded runs still work."
        : s.available < s.runReserve
          ? "Today's free AI allowance for live runs is used up. It resets at 08:00 Malaysia time (00:00 UTC)."
          : null;
  return (
    <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
      <p className="flex-1 text-sm text-ink-2">
        {reason ??
          `Gemma 4 investigates this incident now, step by step. It takes about a minute and uses part of a small free daily allowance (${int(s.available)} of ${int(s.dailyCap)} units left today).`}
      </p>
      <Button variant="primary" disabled={!!reason} onClick={() => model && onStart(model.key)}>
        Start the live run
      </Button>
    </div>
  );
}

/** The numbers behind a run, for people who want them. */
function RunDetails({
  run,
  recording,
  baseline,
  state,
}: {
  run: ReturnType<typeof deriveRun>;
  recording: RunRecording | null;
  baseline: boolean;
  state: RunState;
}) {
  const verified = run.findings.filter((f) => f.verified).length;
  const elapsed = run.span ? run.span.end - run.span.start : 0;
  const neurons = baseline ? null : (run.totals.neurons ?? recording?.result.neurons ?? null);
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
  const rows: [string, React.ReactNode][] = [
    ["Run by", baseline ? "Fixed rules (no AI)" : (recording?.agent.label ?? "Gemma 4 26B")],
    ["Outcome", run.status ? statusLabel(run.status) : "In progress"],
    ["Steps", String(run.totals.turns)],
    ["Tool calls", String(run.totals.toolCalls)],
    ["Clues checked", `${verified} of ${run.findings.length}`],
    [
      "Tokens in / out",
      baseline
        ? "None"
        : `${compact(run.totals.inputTokens)} / ${compact(run.totals.outputTokens)}`,
    ],
    ["Workers AI neurons", neurons !== null ? int(neurons) : "None"],
    ["Time", duration(recording ? recording.result.durationMs : elapsed)],
  ];
  if (state.kind === "live" && state.meter) {
    rows.push([
      "Reserved",
      `${int(state.meter.spent)} of ${int(state.meter.reserved)} neurons used`,
    ]);
  }
  // A recorded AI run says which harness made it (the fixed-rules run is made in the browser).
  if (state.kind === "replay" && state.recording.agent.provider !== "incidentlens.baseline") {
    const harness = harnessVersion(state.recording);
    rows.push([
      "Harness commit",
      <span
        key="harness"
        className={cx("font-mono", harness.marked && "text-warning")}
        title={harness.title}
      >
        {harness.text}
      </span>,
    ]);
  }
  return (
    <details className="rounded-xl border hairline bg-surface px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium text-ink-2 hover:text-ink">
        Run details
      </summary>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-ink-3">{k}</dt>
            <dd className="tabular text-ink">{v}</dd>
          </div>
        ))}
      </dl>
      {recording && run.status && (
        <Button variant="ghost" className="mt-2 -ml-3" onClick={download}>
          Download the run as JSON
        </Button>
      )}
    </details>
  );
}
