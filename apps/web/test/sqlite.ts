import { DatabaseSync } from "node:sqlite";
import type { SqlLike, SqlValue } from "../worker/meter-store.js";

/** node:sqlite behind the same `exec(...).toArray()` shape as Durable Object SQLite. */
export function memorySql(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: SqlValue[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, SqlValue>[];
      return { toArray: () => rows.map((r) => ({ ...r })) };
    },
  };
}
