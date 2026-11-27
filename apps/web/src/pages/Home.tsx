import { listScenarios } from "@incidentlens/scenarios";
import { Badge, Card, SeverityDot } from "../components/ui.js";
import { PLAIN, plainTitle } from "../lib/plain.js";
import { recordingsFor } from "../lib/recordings.js";
import { Link } from "../lib/router.js";

const DIFFICULTY_TONE = { easy: "good", medium: "neutral", hard: "warning" } as const;

const STEPS: [string, string][] = [
  [
    "Something breaks",
    "An alert fires in a simulated online shop: checkout is slow, orders are stuck, pages fail.",
  ],
  [
    "The AI investigates",
    "It searches the shop's logs, measurements and recent changes. It can look but not touch, and every clue it writes down must quote the data, which is checked.",
  ],
  [
    "You see if it was right",
    "It names the cause, shows how it got there, and suggests a fix for a person to approve. Then it's compared with the cause that was planted.",
  ],
];

/** The guided first run: a recorded incident with a clear story. Falls back to the first recorded one. */
const FEATURED = "checkout-latency";

export function Home() {
  const scenarios = listScenarios();
  const recorded = (id: string) => recordingsFor(id).length > 0;
  const featured =
    scenarios.find((s) => s.id === FEATURED && recorded(s.id)) ??
    scenarios.find((s) => recorded(s.id));
  // Every other incident, those with a recorded run first (sort is stable, so catalog order holds).
  const rest = scenarios
    .filter((s) => s !== featured)
    .sort((a, b) => Number(recorded(b.id)) - Number(recorded(a.id)));

  return (
    <div className="space-y-12">
      <section className="max-w-3xl pt-4">
        <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-[2.6rem] sm:leading-[1.1]">
          An AI that works out why a website broke
        </h1>
        <p className="mt-4 text-lg leading-relaxed text-ink-2">
          When an online shop slows down or starts failing, an engineer has to dig through logs and
          graphs to find the cause. IncidentLens is an AI agent that does that detective work, and
          has to show its evidence for every claim.
        </p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how" className="sr-only">
          How it works
        </h2>
        <ol className="grid gap-3 sm:grid-cols-3">
          {STEPS.map(([title, body], i) => (
            <li key={title} className="rounded-xl border hairline bg-surface p-4">
              <span className="text-2xl font-semibold text-accent-ink tabular">{i + 1}</span>
              <h3 className="mt-1 font-semibold">{title}</h3>
              <p className="mt-1 text-sm text-ink-2">{body}</p>
            </li>
          ))}
        </ol>
      </section>

      {featured && (
        <section aria-labelledby="start">
          <h2 id="start" className="text-xl font-semibold">
            Start here
          </h2>
          <p className="mt-1 text-sm text-ink-2">
            A real recorded run of the AI, replayed step by step. It takes about a minute.
          </p>
          <Link
            to={`/incidents/${featured.id}`}
            className="group mt-3 block max-w-xl rounded-xl border border-accent/40 bg-accent/10 p-5 no-underline transition-colors hover:border-accent hover:bg-accent/15"
          >
            <div className="flex items-center gap-2">
              <SeverityDot severity={featured.alert.severity} />
              <span className="text-lg font-semibold text-ink">
                {plainTitle(featured.id, featured.title)}
              </span>
            </div>
            <p className="mt-1 text-sm text-ink-2">
              {PLAIN[featured.id]?.what ?? featured.alert.description}
            </p>
            <span className="mt-4 inline-flex items-center rounded-lg bg-accent px-3 py-1.5 text-sm font-semibold text-white group-hover:bg-accent/85">
              Watch the AI investigate
            </span>
          </Link>
        </section>
      )}

      <section aria-labelledby="incidents">
        <h2 id="incidents" className="text-xl font-semibold">
          {featured ? "More incidents" : "Choose an incident"}
        </h2>
        <p className="mt-1 text-sm text-ink-2">
          Each has a known cause hidden from the AI, and some have red herrings. Recorded ones
          replay a real run of the AI, right or wrong; for the others, you can run the AI live or
          see what fixed rules find.
        </p>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2">
          {rest.map((s) => (
            <li key={s.id}>
              <Link
                to={`/incidents/${s.id}`}
                className="group block h-full rounded-xl border hairline bg-surface p-4 no-underline transition-colors hover:border-accent/50 hover:bg-raised/40"
              >
                <div className="flex items-center gap-2">
                  <SeverityDot severity={s.alert.severity} />
                  <span className="font-semibold text-ink">{plainTitle(s.id, s.title)}</span>
                  <span className="ml-auto flex shrink-0 gap-1.5">
                    {recorded(s.id) && <Badge tone="accent">Recorded</Badge>}
                    <Badge tone={DIFFICULTY_TONE[s.difficulty]} className="capitalize">
                      {s.difficulty}
                    </Badge>
                  </span>
                </div>
                <p className="mt-1 text-sm text-ink-2">
                  {PLAIN[s.id]?.what ?? s.alert.description}
                </p>
                <p className="mt-2 font-mono text-xs text-ink-3">{s.alert.name}</p>
              </Link>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="what" className="grid gap-3 sm:grid-cols-3">
        <h2 id="what" className="sr-only">
          What's behind it
        </h2>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">A simulated shop with real-looking data</h3>
          <p className="mt-1 text-sm text-ink-2">
            Ten services produce about 35,000 traced requests per incident, with logs, measurements,
            deploys and red herrings. The planted cause is never shown to the AI.
          </p>
        </Card>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">Real tools, a real model</h3>
          <p className="mt-1 text-sm text-ink-2">
            The agent uses ten read-only tools through MCP, the standard way AI agents call tools.
            Runs use Gemma 4, an open model on Cloudflare Workers AI.
          </p>
        </Card>
        <Card className="p-4">
          <h3 className="text-sm font-semibold">Evidence that's checked</h3>
          <p className="mt-1 text-sm text-ink-2">
            Reports that cite unchecked clues are sent back, and text in the logs that tries to
            instruct the AI is flagged.{" "}
            <Link to="/about" className="text-accent-ink">
              How it works
            </Link>
          </p>
        </Card>
      </section>
    </div>
  );
}
