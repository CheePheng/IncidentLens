/**
 * End-to-end smoke test in a real browser (Playwright, Chromium):
 * home, an incident with the baseline run, the known-answer comparison, every
 * telemetry tab, the agent trace and About, at desktop and phone widths. Fails
 * on console errors (including CSP violations), missing UI and horizontal
 * overflow at 390 px. Never starts a live (Workers AI) run.
 *
 *   npm run e2e -w @incidentlens/web -- [base-url] [screenshot-dir]
 */
import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:4173";
const OUT = process.argv[3] ?? "test-results/e2e";
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const problems = [];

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

const d = await page(1280, 860);
await d.goto(`${BASE}/`);
await d.waitForSelector("text=An AI that works out why a website broke");
await d.waitForSelector("text=Watch the AI investigate");
await d.screenshot({ path: `${OUT}/home-desktop.png`, fullPage: true });

await d.goto(`${BASE}/incidents/checkout-latency`);
await d.getByRole("button", { name: "Skip to end" }).click({ timeout: 30_000 });
await d
  .waitForSelector("text=Report accepted", { timeout: 60_000 })
  .catch(() => problems.push("no 'Report accepted' after skipping to the end"));
await d.waitForTimeout(500);
await d.screenshot({ path: `${OUT}/incident-desktop.png`, fullPage: true });
await d
  .waitForSelector("text=Was it right?", { timeout: 10_000 })
  .catch(() => problems.push("no 'Was it right?' panel"));
await d.locator("#answer").screenshot({ path: `${OUT}/report-desktop.png` });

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
  .waitForSelector("text=critical path", { timeout: 30_000 })
  .catch(() => problems.push("no trace waterfall"));
await d.screenshot({ path: `${OUT}/telemetry-traces.png`, fullPage: true });
await d.getByRole("tab", { name: "Behind the scenes" }).click();
await d.waitForTimeout(500);
await d.screenshot({ path: `${OUT}/agent-trace.png`, fullPage: true });

await d.goto(`${BASE}/about`);
await d.waitForSelector("text=Rule-based baseline (no AI)");
await d.screenshot({ path: `${OUT}/about-desktop.png`, fullPage: true });

const m = await page(390, 844);
await m.goto(`${BASE}/`);
await m.waitForSelector("text=Watch the AI investigate");
await m.screenshot({ path: `${OUT}/home-mobile.png`, fullPage: true });
await m.goto(`${BASE}/incidents/checkout-errors-timeouts`);
await m.waitForSelector("text=No recorded AI run for this incident yet");
await m.getByRole("button", { name: "Compare: fixed rules, no AI" }).click();
await m
  .getByRole("button", { name: "Skip to end" })
  .click({ timeout: 30_000 })
  .catch(() => {});
await m
  .waitForSelector("text=Report accepted", { timeout: 60_000 })
  .catch(() => problems.push("mobile: the fixed rules gave no report"));
await m.waitForTimeout(500);
await m.screenshot({ path: `${OUT}/incident-mobile.png`, fullPage: true });
const overflow = await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
if (overflow > 0) problems.push(`mobile: page is ${overflow}px wider than the viewport`);

await browser.close();
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`e2e smoke passed against ${BASE}; screenshots in ${OUT}`);
