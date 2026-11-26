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
      verified: verification === "exact" || verification === "normalized",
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
  return "quote_not_found";
}
