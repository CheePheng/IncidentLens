/**
 * End-to-end smoke test in a real browser (Playwright, Chromium):
 * home, an incident with its run, the known-answer comparison, every
 * telemetry tab, the agent trace and About, at desktop and phone widths. Fails
 * on console errors (including CSP violations), missing UI and horizontal
 * overflow at 390 px. Never starts a live (Workers AI) run.
 *
 * Which incidents have a recorded run, and how each recording ended, is read
 * from src/recordings (scripts/recorded-runs.mjs) and never written in here:
 * recordings are published as they are, so the test has to hold with none,
 * some or all of them, and with one that ended without a report. The site
 * under test must be built from that folder.
 *
 *   npm run e2e -w @incidentlens/web -- [base-url] [screenshot-dir] [recordings-dir]
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import {
  aboutOutcomes,
  answerWords,
  expectations,
  outcomeLabel,
  outcomeMismatch,
  readRecordings,
} from "./recorded-runs.mjs";

const BASE = process.argv[2] ?? "http://localhost:4173";
const OUT = process.argv[3] ?? "test-results/e2e";
const RECORDINGS = process.argv[4] ?? fileURLToPath(new URL("../src/recordings", import.meta.url));
/** The incident whose page gets the whole walk-through (telemetry tabs, trace, screenshots). */
const WALKTHROUGH = "checkout-latency";
/** The incident opened at phone width. */
const PHONE = "checkout-errors-timeouts";

mkdirSync(OUT, { recursive: true });
/** @type {string[]} */
const problems = [];
// Whatever was noticed is printed at the end, also when a later step throws and ends the run.
process.on("exit", () => {
  if (problems.length) console.error(problems.join("\n"));
});
const expected = expectations(readRecordings(RECORDINGS));
for (const p of expected.problems) problems.push(`src/recordings: ${p}`);
/** Incident id → the recording its page replays. */
const recorded = expected.replayed;
const browser = await chromium.launch();

/**
 * @param {number} width
 * @param {number} height
 */
async function page(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  p.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning")
      problems.push(`[${width}px console.${m.type()}] ${m.text()}`);
  });
  p.on("pageerror", (e) => problems.push(`[${width}px pageerror] ${e.message}`));
  return p;
}

/**
 * The home page offers a recorded run to start with exactly when there is one, and marks
 * exactly the incidents that have a recording. Returns every incident it lists and the one
 * "Start here" opens.
 *
 * @param {import("playwright").Page} p
 * @param {string} where
 */
async function checkHome(p, where) {
  await p
    .waitForSelector(
      recorded.size > 0 ? "text=Watch the AI investigate" : "text=Choose an incident",
    )
    .catch(() =>
      problems.push(
        recorded.size > 0
          ? `${where}: no 'Watch the AI investigate' although ${recorded.size} incidents have a recording`
          : `${where}: no 'Choose an incident' although nothing is recorded`,
      ),
    );
  const links = await p.locator('main a[href^="/incidents/"]').evaluateAll((anchors) =>
    anchors.map((a) => ({
      id: decodeURIComponent((a.getAttribute("href") ?? "").split("/").pop() ?? ""),
      start: (a.textContent ?? "").includes("Watch the AI investigate"),
      badge: [...a.querySelectorAll("span")].some((s) => s.textContent?.trim() === "Recorded"),
    })),
  );
  const starts = links.filter((l) => l.start).map((l) => l.id);
  if (starts.length !== Math.min(recorded.size, 1))
    problems.push(
      `${where}: ${starts.length} 'Start here' links, expected ${Math.min(recorded.size, 1)}`,
    );
  const marked = links
    .filter((l) => l.start || l.badge)
    .map((l) => l.id)
    .sort();
  const want = [...recorded.keys()].sort();
  if (marked.join() !== want.join())
    problems.push(
      `${where}: the page shows recorded runs for [${marked.join(", ")}], but ${RECORDINGS} holds [${want.join(", ")}] (was the site built from this folder?)`,
    );
  return { ids: [...new Set(links.map((l) => l.id))], start: starts[0] };
}

/**
 * Waits for a run to be replaying on the open incident page: its controls are on screen. A
 * short recording can finish replaying by itself, which leaves "Replay" in their place.
 *
 * @param {import("playwright").Page} p
 */
function replayOnScreen(p) {
  return p
    .getByRole("button", { name: "Skip to end" })
    .or(p.getByRole("button", { name: "Replay", exact: true }))
    .first()
    .waitFor({ timeout: 30_000 })
    .then(
      () => true,
      () => false,
    );
}

/**
 * Brings the replay on screen to its end. False when no replay is on screen.
 *
 * @param {import("playwright").Page} p
 */
async function skipToEnd(p) {
  const replaying = await replayOnScreen(p);
  if (replaying)
    await p
      .getByRole("button", { name: "Skip to end" })
      .click({ timeout: 2_000 })
      .catch(() => {}); // already at its end
  return replaying;
}

/**
 * How an incident page must look once the run on it has been skipped to its end.
 *
 * @param {import("playwright").Page} p
 * @param {string} where
 * @param {string} status
 */
async function expectEnded(p, where, status) {
  const label = outcomeLabel(status);
  await p
    .waitForSelector(`text=${label}`, { timeout: 60_000 })
    .catch(() => problems.push(`${where}: no '${label}' after skipping to the end`));
  await p
    .waitForSelector("text=Was it right?", { timeout: 10_000 })
    .catch(() => problems.push(`${where}: no 'Was it right?' panel`));
  // A run with a report shows it; a run without one says there is nothing to compare.
  const answer = answerWords(status);
  await p
    .waitForSelector(`text=${answer}`, { timeout: 10_000 })
    .catch(() => problems.push(`${where}: no '${answer}' next to the run`));
}

/**
 * Starts the fixed-rules run on the open incident page and waits until it is the run on screen.
 *
 * @param {import("playwright").Page} p
 * @param {string} where
 */
async function compareFixedRules(p, where) {
  await p.getByRole("button", { name: "Compare: fixed rules, no AI" }).click();
  await p
    .getByRole("heading", { name: "Fixed rules, not AI" })
    .waitFor({ timeout: 60_000 })
    .catch(() => problems.push(`${where}: the fixed-rules run did not start`));
}

const d = await page(1280, 860);
await d.goto(`${BASE}/`);
await d.waitForSelector("text=An AI that works out why a website broke");
const home = await checkHome(d, "home");
await d.screenshot({ path: `${OUT}/home-desktop.png`, fullPage: true });

// "Start here" opens the replay of a recorded run.
if (home.start) {
  await d.getByRole("link", { name: /Watch the AI investigate/ }).click();
  if (!(await replayOnScreen(d)))
    problems.push(`'Start here' did not open a replay of ${home.start}`);
  if (!d.url().endsWith(`/incidents/${home.start}`))
    problems.push(`'Start here' went to ${d.url()}, not to ${home.start}`);
}

await d.goto(`${BASE}/incidents/${WALKTHROUGH}`);
const walk = recorded.get(WALKTHROUGH);
if (walk) {
  if (!(await skipToEnd(d)))
    problems.push(`${WALKTHROUGH}: its recorded run (${walk.file}) did not start replaying`);
  await expectEnded(d, WALKTHROUGH, walk.status);
} else {
  // Nothing recorded for it: the page says so, and the fixed rules stand in for the walk-through.
  await d.waitForSelector("text=No recorded AI run for this incident yet");
  await compareFixedRules(d, WALKTHROUGH);
  await skipToEnd(d);
  await expectEnded(d, `${WALKTHROUGH} (fixed rules)`, "completed");
}
await d.waitForTimeout(500);
await d.screenshot({ path: `${OUT}/incident-desktop.png`, fullPage: true });
await d.locator("#answer").screenshot({ path: `${OUT}/report-desktop.png` });

// A recorded run names the harness that made it in its run details, as its file says: the
// commit's first seven characters, marked when it had uncommitted changes or is not known.
if (walk) {
  const file = JSON.parse(readFileSync(join(RECORDINGS, walk.file), "utf8"));
  const commit = file.harness?.commit;
  const short =
    typeof commit === "string" && /^[0-9a-f]{7,40}$/i.test(commit) && commit.slice(0, 7);
  const want = !short
    ? "not recorded"
    : file.harness.dirty
      ? `${short}, uncommitted changes`
      : short;
  await d.getByText("Run details", { exact: true }).click();
  const shown = await d
    .locator("dt", { hasText: "Harness commit" })
    .locator("xpath=following-sibling::dd[1]")
    .textContent({ timeout: 10_000 })
    .catch(() => null);
  if (shown?.trim() !== want)
    problems.push(`${WALKTHROUGH}: run details show harness commit '${shown}', not '${want}'`);
}

await d.getByRole("tab", { name: "The data it searched" }).click();
await d.waitForSelector("text=Requests/min", { timeout: 30_000 });
await d.screenshot({ path: `${OUT}/telemetry-services.png`, fullPage: true });
await d.getByRole("tab", { name: "Metrics" }).click();
await d
  .waitForSelector("figure svg", { timeout: 30_000 })
  .catch(() => problems.push("no metric chart"));
await d
  .locator("select")
  .nth(0)
  .selectOption("inventory-db")
  .catch((e) => problems.push(`select service: ${e.message}`));
await d.waitForTimeout(800);
const box = await d.locator("figure svg").boundingBox();
if (box) await d.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5);
await d.waitForTimeout(300);
await d.screenshot({ path: `${OUT}/telemetry-metrics.png`, fullPage: true });
await d.getByRole("tab", { name: "Logs" }).click();
await d.waitForSelector("text=Lowest severity", { timeout: 30_000 });
await d.waitForTimeout(800);
await d.screenshot({ path: `${OUT}/telemetry-logs.png`, fullPage: true });
await d.getByRole("tab", { name: "Traces" }).click();
await d.waitForTimeout(1200);
await d
  .locator("ul li button")
  .filter({ hasText: /\d\s?m?s\b/ })
  .first()
  .click()
  .catch((e) => problems.push(`trace click: ${e.message}`));
await d
  .waitForSelector("text=25% or more", { timeout: 30_000 })
  .catch(() => problems.push("no trace waterfall"));
// Bars are colored by their share of the trace's own time. Every span of a simulated trace is
// on the critical path, so coloring by that painted them all alike; this trace must not be.
const tones = await d
  .locator("li > span.relative > span.absolute")
  .evaluateAll((bars) => [
    ...new Set(bars.map((b) => /** @type {HTMLElement} */ (b).style.background)),
  ]);
if (tones.length < 2)
  problems.push(`trace waterfall: every bar has the same color (${tones.join(", ") || "no bars"})`);
await d.screenshot({ path: `${OUT}/telemetry-traces.png`, fullPage: true });
await d.getByRole("tab", { name: "Behind the scenes" }).click();
await d.waitForTimeout(500);
await d.screenshot({ path: `${OUT}/agent-trace.png`, fullPage: true });

// Every other recorded run replays to the end its recording has, with or without a report.
for (const [id, recording] of recorded) {
  if (id === WALKTHROUGH) continue;
  await d.goto(`${BASE}/incidents/${id}`);
  if (await skipToEnd(d)) await expectEnded(d, id, recording.status);
  else problems.push(`${id}: its recorded run (${recording.file}) did not start replaying`);
}

// An incident without a recording says so and offers the live run and the fixed rules.
const unrecorded = home.ids.find((id) => !recorded.has(id) && id !== WALKTHROUGH);
if (unrecorded) {
  await d.goto(`${BASE}/incidents/${unrecorded}`);
  await d
    .waitForSelector("text=No recorded AI run for this incident yet", { timeout: 30_000 })
    .catch(() => problems.push(`${unrecorded}: no 'No recorded AI run for this incident yet'`));
  for (const name of ["Run the AI live", "Compare: fixed rules, no AI"]) {
    await d
      .getByRole("button", { name })
      .waitFor({ timeout: 10_000 })
      .catch(() => problems.push(`${unrecorded}: no '${name}' button`));
  }
}

await d.goto(`${BASE}/about`);
await d.waitForSelector("text=Rule-based baseline (no AI)");
// The recorded-runs table has one run for every recording, each ended the way its recording did.
if (Object.keys(expected.outcomes).length === 0) {
  await d
    .waitForSelector("text=No recorded runs yet", { timeout: 30_000 })
    .catch(() => problems.push("about: no 'No recorded runs yet' although nothing is recorded"));
} else {
  const table = d.getByRole("table", { name: "Recorded Workers AI runs" });
  const listed = await table.waitFor({ timeout: 30_000 }).then(
    () => true,
    () => false,
  );
  if (!listed) problems.push("about: no table of recorded runs");
  else {
    const headers = await table.locator("thead th").allTextContents();
    const rows = await table
      .locator("tbody tr")
      .evaluateAll((trs) =>
        trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent ?? "")),
      );
    const shown = aboutOutcomes(headers, rows);
    const mismatch = typeof shown === "string" ? shown : outcomeMismatch(shown, expected.outcomes);
    if (mismatch) problems.push(`about: ${mismatch}`);
  }
}
if ((await d.getByText("could not be loaded").count()) > 0)
  problems.push("about: the page says a recorded run could not be loaded");
await d.screenshot({ path: `${OUT}/about-desktop.png`, fullPage: true });

const m = await page(390, 844);
await m.goto(`${BASE}/`);
await checkHome(m, "mobile home");
await m.screenshot({ path: `${OUT}/home-mobile.png`, fullPage: true });
await m.goto(`${BASE}/incidents/${PHONE}`);
if (recorded.has(PHONE)) {
  // Its recorded run starts replaying; the comparison is offered next to it.
  if (!(await replayOnScreen(m)))
    problems.push(`mobile: the recorded run of ${PHONE} did not start replaying`);
} else {
  await m.waitForSelector("text=No recorded AI run for this incident yet");
}
await compareFixedRules(m, "mobile");
await skipToEnd(m);
await m
  .waitForSelector("text=Report accepted", { timeout: 60_000 })
  .catch(() => problems.push("mobile: the fixed rules gave no report"));
await m.waitForTimeout(500);
await m.screenshot({ path: `${OUT}/incident-mobile.png`, fullPage: true });
const overflow = await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
if (overflow > 0) problems.push(`mobile: page is ${overflow}px wider than the viewport`);

// About at phone width: its tables scroll inside their boxes, the page itself does not.
await m.goto(`${BASE}/about`);
await m.waitForSelector("text=Rule-based baseline (no AI)");
await m
  .getByRole("table", { name: "Recorded Workers AI runs" })
  .or(m.getByText("No recorded runs yet"))
  .first()
  .waitFor({ timeout: 30_000 })
  .catch(() => problems.push("mobile about: the recorded runs did not load"));
await m.waitForTimeout(300);
await m.screenshot({ path: `${OUT}/about-mobile.png`, fullPage: true });
const aboutOverflow = await m.evaluate(
  () => document.documentElement.scrollWidth - window.innerWidth,
);
if (aboutOverflow > 0)
  problems.push(`mobile about: page is ${aboutOverflow}px wider than the viewport`);

await browser.close();
if (problems.length) process.exit(1);
console.log(`e2e smoke passed against ${BASE}; screenshots in ${OUT}`);
