/**
 * Neuron accounting for live investigations.
 *
 * Workers AI's free allocation is shared by everything on the account, so this
 * app keeps its own daily cap. A live run reserves a fixed allowance up front
 * (so it can always finish once started), each model call is checked against
 * that reservation, and the neurons Workers AI reports are recorded. Unused
 * reservation goes back to the pool when the run finishes or expires.
 *
 * Visitors are keyed on a SHA-256 of their network with a random key for the
 * day. The key is deleted once the day is over, so a stored hash cannot be
 * traced back to an address by trying them all. IP addresses are never stored.
 *
 * The store runs over a minimal SQL interface: Durable Object SQLite in
 * production, `node:sqlite` in tests.
 */

export type SqlValue = string | number | null;

export interface SqlLike {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, SqlValue>[] };
}

export interface MeterConfig {
  /** Neurons this app may use per UTC day, live runs and recordings together. */
  dailyCap: number;
  /** Reservation for one visitor run. */
  runReserve: number;
  /** Reservation for a recorder run (authenticated, used to make the recorded demos). */
  recorderRunReserve: number;
  visitorRunsPerDay: number;
  runTtlMs: number;
  liveRuns: boolean;
}

export interface MeterStatus {
  day: string;
  dailyCap: number;
  spent: number;
  /** Neurons a new run could still reserve today. */
  available: number;
  /** What a visitor's live run reserves: one can start while `available` is at least this. */
  runReserve: number;
  /** What a recorder run reserves: a recording can start only while `available` is at least this. */
  recorderRunReserve: number;
  visitorRunsLeft: number;
  liveRuns: boolean;
  /** Next reset (00:00 UTC), epoch ms. */
  resetsAt: number;
}

export type StartRunResult =
  | { ok: true; id: string; token: string; reserved: number; expiresAt: number }
  | { ok: false; code: "live_runs_off" | "visitor_limit" | "daily_cap"; message: string };

export type BeginCallResult =
  | { ok: true; spent: number; reserved: number }
  | {
      ok: false;
      code: "unknown_run" | "run_finished" | "run_expired" | "run_budget_exhausted";
      message: string;
    };

export const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

const nextReset = (now: number) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const num = (v: SqlValue | undefined) => (typeof v === "number" ? v : Number(v ?? 0));

export class MeterStore {
  constructor(private readonly sql: SqlLike) {
    sql.exec(`CREATE TABLE IF NOT EXISTS day_keys (day TEXT PRIMARY KEY, key TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      visitor TEXT NOT NULL,
      day TEXT NOT NULL,
      model TEXT NOT NULL,
      scenario TEXT NOT NULL,
      recorder INTEGER NOT NULL,
      reserved REAL NOT NULL,
      spent REAL NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      finished_at INTEGER
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS runs_by_day ON runs (day, visitor)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS spend (
      day TEXT NOT NULL,
      model TEXT NOT NULL,
      calls INTEGER NOT NULL,
      neurons REAL NOT NULL,
      PRIMARY KEY (day, model)
    )`);
  }

  /** The visitor key for today (creates today's random key on first use). */
  async visitor(network: string, now: number): Promise<string> {
    const day = utcDay(now);
    let key = this.sql.exec(`SELECT key FROM day_keys WHERE day = ?`, day).toArray()[0]?.key;
    if (typeof key !== "string") {
      key = randomHex(32);
      this.sql.exec(`INSERT OR IGNORE INTO day_keys (day, key) VALUES (?, ?)`, day, key);
      key = String(this.sql.exec(`SELECT key FROM day_keys WHERE day = ?`, day).toArray()[0]!.key);
    }
    return (await sha256Hex(`${key}:${network}`)).slice(0, 32);
  }

  status(visitor: string, now: number, cfg: MeterConfig): MeterStatus {
    this.cleanUp(now);
    const day = utcDay(now);
    const spent = this.spentToday(day);
    const runs = num(
      this.sql
        .exec(
          `SELECT COUNT(*) AS n FROM runs WHERE day = ? AND visitor = ? AND recorder = 0`,
          day,
          visitor,
        )
        .toArray()[0]?.n ?? 0,
    );
    return {
      day,
      dailyCap: cfg.dailyCap,
      spent: Math.round(spent * 10) / 10,
      available: Math.max(0, Math.floor(cfg.dailyCap - spent - this.outstanding(day, now))),
      runReserve: cfg.runReserve,
      recorderRunReserve: cfg.recorderRunReserve,
      visitorRunsLeft: Math.max(0, cfg.visitorRunsPerDay - runs),
      liveRuns: cfg.liveRuns,
      resetsAt: nextReset(now),
    };
  }

  async startRun(
    opts: { visitor: string; model: string; scenario: string; recorder: boolean },
    now: number,
    cfg: MeterConfig,
  ): Promise<StartRunResult> {
    // Hash the token before touching the tables, so the checks and the insert
    // below run without an await in between (one atomic step in a Durable Object).
    const token = randomHex(24);
    const tokenHash = await sha256Hex(token);
    const id = `run_${randomHex(8)}`;

    if (!cfg.liveRuns && !opts.recorder) {
      return { ok: false, code: "live_runs_off", message: "Live runs are switched off right now." };
    }
    const status = this.status(opts.visitor, now, cfg);
    if (!opts.recorder && status.visitorRunsLeft <= 0) {
      return {
        ok: false,
        code: "visitor_limit",
        message: "You have used today's live run. Recorded investigations are always available.",
      };
    }
    const reserve = opts.recorder ? cfg.recorderRunReserve : cfg.runReserve;
    if (status.available < reserve) {
      return {
        ok: false,
        code: "daily_cap",
        // A recorder run reserves more than a visitor's, so it can be refused while the status
        // still shows room for a visitor run: say which number was short.
        message: opts.recorder
          ? `A recorder run reserves ${reserve} neurons and ${status.available} are available today. The allowance resets at 00:00 UTC.`
          : "Today's free AI allowance for live runs is used up. It resets at 00:00 UTC.",
      };
    }
    const expiresAt = now + cfg.runTtlMs;
    this.sql.exec(
      `INSERT INTO runs (id, token_hash, visitor, day, model, scenario, recorder, reserved, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      tokenHash,
      opts.visitor,
      utcDay(now),
      opts.model,
      opts.scenario,
      opts.recorder ? 1 : 0,
      reserve,
      now,
      expiresAt,
    );
    return { ok: true, id, token, reserved: reserve, expiresAt };
  }

  /** Checks that a call estimated at `estimate` neurons fits the run's reservation. */
  async beginCall(
    opts: { id: string; token: string; estimate: number },
    now: number,
  ): Promise<BeginCallResult> {
    const tokenHash = await sha256Hex(opts.token);
    const run = this.sql
      .exec(`SELECT * FROM runs WHERE id = ? AND token_hash = ?`, opts.id, tokenHash)
      .toArray()[0];
    if (!run) return { ok: false, code: "unknown_run", message: "Unknown run or wrong token." };
    if (run.finished_at !== null)
      return { ok: false, code: "run_finished", message: "This run has finished." };
    if (num(run.expires_at) <= now)
      return { ok: false, code: "run_expired", message: "This run has expired." };
    const spent = num(run.spent);
    const reserved = num(run.reserved);
    if (spent + opts.estimate > reserved) {
      return {
        ok: false,
        code: "run_budget_exhausted",
        message: "This run has used its neuron allowance.",
      };
    }
    return { ok: true, spent, reserved };
  }

  /** Records what a call cost (the neurons Workers AI reported, or an estimate if it never answered). */
  endCall(
    opts: { id: string; model: string; neurons: number },
    now: number,
  ): { spent: number; reserved: number } {
    const neurons = Math.max(0, opts.neurons);
    this.sql.exec(
      `UPDATE runs SET spent = spent + ?, calls = calls + 1 WHERE id = ?`,
      neurons,
      opts.id,
    );
    this.sql.exec(
      `INSERT INTO spend (day, model, calls, neurons) VALUES (?, ?, 1, ?)
       ON CONFLICT (day, model) DO UPDATE SET calls = calls + 1, neurons = neurons + excluded.neurons`,
      utcDay(now),
      opts.model,
      neurons,
    );
    const run = this.sql
      .exec(`SELECT spent, reserved FROM runs WHERE id = ?`, opts.id)
      .toArray()[0];
    return { spent: num(run?.spent), reserved: num(run?.reserved) };
  }

  async finishRun(opts: { id: string; token: string }, now: number): Promise<boolean> {
    const tokenHash = await sha256Hex(opts.token);
    const rows = this.sql
      .exec(
        `UPDATE runs SET finished_at = ? WHERE id = ? AND token_hash = ? AND finished_at IS NULL RETURNING id`,
        now,
        opts.id,
        tokenHash,
      )
      .toArray();
    return rows.length > 0;
  }

  /** Neurons recorded today across all models. */
  spentToday(day: string): number {
    return num(
      this.sql
        .exec(`SELECT COALESCE(SUM(neurons), 0) AS n FROM spend WHERE day = ?`, day)
        .toArray()[0]?.n,
    );
  }

  /** Reserved but not yet spent by today's active runs. */
  private outstanding(day: string, now: number): number {
    return num(
      this.sql
        .exec(
          `SELECT COALESCE(SUM(MAX(reserved - spent, 0)), 0) AS n FROM runs
           WHERE day = ? AND finished_at IS NULL AND expires_at > ?`,
          day,
          now,
        )
        .toArray()[0]?.n,
    );
  }

  /**
   * Drops earlier days' keys and runs (spend totals are kept for a week). A run
   * that started before midnight is kept until it expires, so it can finish.
   */
  private cleanUp(now: number) {
    const today = utcDay(now);
    const weekAgo = utcDay(now - 7 * 86_400_000);
    this.sql.exec(`DELETE FROM day_keys WHERE day < ?`, today);
    this.sql.exec(`DELETE FROM runs WHERE day < ? AND expires_at <= ?`, today, now);
    this.sql.exec(`DELETE FROM spend WHERE day < ?`, weekAgo);
  }
}
