import { listScenarios } from "@incidentlens/scenarios";
import { Badge, Card, SeverityDot } from "../components/ui.js";
import { recordingsFor } from "../lib/recordings.js";
import { Link } from "../lib/router.js";

const DIFFICULTY_TONE = { easy: "good", medium: "neutral", hard: "warning" } as const;

export function Home() {
  const scenarios = listScenarios();
  return (
    <div className="space-y-10">
      <section className="max-w-3xl pt-4">
        <p className="text-sm font-medium text-accent-ink">Open source · runs in your browser</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight sm:text-4xl">
          Watch an AI agent investigate a production incident
        </h1>
        <p className="mt-3 text-base leading-relaxed text-ink-2">
          Pick an alert. The agent queries traces, logs, metrics and recent changes through
          read-only MCP tools, records evidence as it goes and writes a root cause report. Every
          finding quotes the tool output it came from, and the quote is checked before the report
          can cite it.
        </p>
      </section>

      <section aria-labelledby="incidents">
        <h2 id="incidents" className="mb-3 text-sm font-medium uppercase tracking-wide text-ink-3">
          Choose an incident
        </h2>
        <ul className="grid gap-3 sm:grid-cols-2">
          {scenarios.map((s) => {
            const recorded = recordingsFor(s.id).length > 0;
            return (
              <li key={s.id}>
                <Link
                  to={`/incidents/${s.id}`}
                  className="group block h-full rounded-xl border hairline bg-surface p-4 no-underline transition-colors hover:border-accent/50 hover:bg-raised/40"
                >
                  <div className="flex items-center gap-2">
                    <SeverityDot severity={s.alert.severity} />
                    <span className="font-mono text-sm font-semibold text-ink">{s.alert.name}</span>
                    <span className="ml-auto text-xs text-ink-3">{s.alert.service}</span>
                  </div>
                  <p className="mt-2 text-sm text-ink-2">{s.alert.description}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <Badge tone={DIFFICULTY_TONE[s.difficulty]}>{s.difficulty}</Badge>
                    {recorded && <Badge tone="accent">recorded AI run</Badge>}
                    <span className="ml-auto text-sm font-medium text-accent-ink group-hover:underline">
                      Investigate →
                    </span>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-labelledby="what" className="grid gap-3 sm:grid-cols-3">
        <h2 id="what" className="sr-only">
          What you are looking at
        </h2>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">Realistic synthetic telemetry</h3>
          <p className="mt-1 text-sm text-ink-2">
            A seeded simulator of a ten-service shop generates about 35,000 spans per incident, with
            correlated logs, per-pod metrics, deploys and red herrings. The known answer is never
            shown to the agent.
          </p>
        </Card>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">Real tools, real agent</h3>
          <p className="mt-1 text-sm text-ink-2">
            The agent calls an MCP server over the telemetry and loads investigation playbooks as
            MCP skills. Live runs use Gemma 4 on Cloudflare Workers AI; a rule-based baseline shows
            what the same tools do without AI.
          </p>
        </Card>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">Checked evidence</h3>
          <p className="mt-1 text-sm text-ink-2">
            Reports that cite unverified findings or change ids no tool returned are rejected.
            Telemetry that tries to instruct the agent is flagged as untrusted.{" "}
            <Link to="/about" className="text-accent-ink">
              How it works
            </Link>
          </p>
        </Card>
      </section>
    </div>
  );
}
