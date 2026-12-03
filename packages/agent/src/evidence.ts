/**
 * The evidence ledger keeps every tool output the agent saw and the findings
 * it recorded. A finding is verified when its quote occurs in the cited
 * output, so a report can only rest on things the tools actually returned.
 */

export interface ToolCallRecord {
  /** Short id shown to the model: C1, C2, ... */
  id: string;
  tool: string;
  args: unknown;
  output: string;
  isError: boolean;
  turn: number;
  attempts: number;
  durationMs: number;
}

export type Verification =
  | "exact"
  | "normalized"
  /**
   * JSON fields quoted from memory (some left out, another order, a space after the colon):
   * each one is verbatim inside one object of the result.
   */
  | "fields"
  | "quote_not_found"
  | "unknown_call"
  | "error_result";

export interface Finding {
  /** F1, F2, ... */
  id: string;
  statement: string;
  call_id: string;
  quote: string;
  verified: boolean;
  verification: Verification;
  turn: number;
}

export interface LedgerState {
  calls: ToolCallRecord[];
  findings: Finding[];
}

export const MIN_QUOTE_LENGTH = 4;

/** Lowercase, JSON escapes undone, whitespace collapsed. */
export function normalizeForQuote(s: string): string {
  return s
    .replace(/\\"/g, '"')
    .replace(/\\n|\\r|\\t/g, " ")
    .replace(/\\\\/g, "\\")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export class EvidenceLedger {
  readonly calls: ToolCallRecord[];
  readonly findings: Finding[];

  constructor(state?: LedgerState) {
    this.calls = state ? [...state.calls] : [];
    this.findings = state ? [...state.findings] : [];
  }

  nextCallId(): string {
    return `C${this.calls.length + 1}`;
  }

  addCall(record: ToolCallRecord): void {
    this.calls.push(record);
  }

  getCall(id: string): ToolCallRecord | undefined {
    return this.calls.find((c) => c.id === id.trim().toUpperCase());
  }

  recordFinding(
    input: { statement: string; call_id: string; quote: string },
    turn: number,
  ): Finding {
    const call = this.getCall(input.call_id);
    const verification = verify(call, input.quote);
    const finding: Finding = {
      id: `F${this.findings.length + 1}`,
      statement: input.statement,
      call_id: call?.id ?? input.call_id,
      quote: input.quote,
      verified:
        verification === "exact" || verification === "normalized" || verification === "fields",
      verification,
      turn,
    };
    this.findings.push(finding);
    return finding;
  }

  getFinding(id: string): Finding | undefined {
    return this.findings.find((f) => f.id === id.trim().toUpperCase());
  }

  /** True when `text` occurs in any successful tool output (e.g. a change id the report names). */
  seenInOutputs(text: string): boolean {
    const needle = normalizeForQuote(text);
    return this.calls.some((c) => !c.isError && normalizeForQuote(c.output).includes(needle));
  }

  /**
   * True when `id` is, ignoring case, the `id` of a change event in a successful list_changes
   * result. A piece of an id ("4417") or a value from a change's record (its migration id) is
   * not: scoring and the pages compare whole change ids.
   */
  isChangeId(id: string): boolean {
    const wanted = id.trim().toLowerCase();
    return this.calls.some((c) => {
      if (c.isError || c.tool !== "list_changes") return false;
      for (const m of c.output.matchAll(/"id"\s*:\s*"((?:[^"\\]|\\.)*)"/g))
        if (m[1]!.toLowerCase() === wanted) return true;
      return false;
    });
  }

  toJSON(): LedgerState {
    return { calls: this.calls, findings: this.findings };
  }
}

function verify(call: ToolCallRecord | undefined, quote: string): Verification {
  if (!call) return "unknown_call";
  if (call.isError) return "error_result";
  if (quote.trim().length < MIN_QUOTE_LENGTH) return "quote_not_found";
  if (call.output.includes(quote)) return "exact";
  if (normalizeForQuote(call.output).includes(normalizeForQuote(quote))) return "normalized";
  if (fieldsInOneObject(call.output, quote)) return "fields";
  return "quote_not_found";
}

/** One JSON field: "key": then a string, number, boolean or null. */
const FIELD =
  /"[^"\\]+"\s*:\s*(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null)/g;

/**
 * Small models quote JSON by rebuilding the object from memory: they leave fields out, change
 * their order and put a space after the colon. Such a quote still counts when it is nothing but
 * fields and every one occurs character for character, apart from the space around its colon, as
 * a direct member of one object in the result. A changed value, a field from another object or
 * any free text fails.
 */
export function fieldsInOneObject(output: string, quote: string): boolean {
  const fields = quote.match(FIELD)?.map((f) => f.replace(/"\s*:\s*/, '":'));
  if (!fields || fields.length === 0) return false;
  if (quote.replace(FIELD, "").replace(/[\s,{}[\]]/g, "") !== "") return false;
  return directMembers(output).some((members) => fields.every((f) => members.includes(f)));
}

/** For each object in a JSON text, its own members with nested objects and arrays blanked out. */
function directMembers(json: string): string[] {
  const out: string[] = [];
  const stack: { members: string; object: boolean }[] = [];
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]!;
    const top = stack.at(-1);
    if (ch === '"') {
      let j = i + 1;
      for (; j < json.length && json[j] !== '"'; j++) if (json[j] === "\\") j++;
      if (top) top.members += json.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "{" || ch === "[") {
      if (top) top.members += "…";
      stack.push({ members: "", object: ch === "{" });
    } else if (ch === "}" || ch === "]") {
      const done = stack.pop();
      if (done?.object) out.push(done.members);
    } else if (top) {
      top.members += ch;
    }
  }
  return out;
}
