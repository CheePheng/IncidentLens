import { ROOT_CAUSE_CATEGORIES } from "@incidentlens/scenarios";
import { z } from "zod";

const findingIds = z.array(z.string().max(20)).max(20);

/** What the model submits through the `submit_report` tool. */
export const ReportSchema = z.strictObject({
  summary: z.string().min(1).max(2000).describe("Two or three sentences for an on-call engineer"),
  root_cause: z.strictObject({
    component: z
      .string()
      .min(1)
      .max(200)
      .describe(
        "The component at fault: a service, datastore, external dependency, zone or job, using the names from the tools",
      ),
    category: z.enum(ROOT_CAUSE_CATEGORIES),
    description: z.string().min(1).max(3000).describe("The mechanism from cause to symptom"),
    triggering_change_id: z
      .string()
      .max(100)
      .nullable()
      .describe("Id of the change event that triggered the incident, or null if none did"),
    finding_ids: findingIds.describe("Verified findings that support the root cause"),
  }),
  causal_chain: z
    .array(z.strictObject({ step: z.string().min(1).max(1000), finding_ids: findingIds }))
    .max(15)
    .describe("Ordered steps from the cause to the alerted symptom"),
  ruled_out: z
    .array(
      z.strictObject({
        hypothesis: z.string().min(1).max(500),
        reason: z.string().min(1).max(1000),
        finding_ids: findingIds,
      }),
    )
    .max(15)
    .describe("Alternative explanations you checked and why they do not hold"),
  remediation: z
    .array(
      z.strictObject({
        action: z.string().min(1).max(1000),
        risk: z.enum(["low", "medium", "high"]),
        rationale: z.string().min(1).max(1000),
      }),
    )
    .max(10)
    .describe("Proposed steps for a human to approve; nothing is executed"),
  confidence: z.enum(["low", "medium", "high"]),
  open_questions: z.array(z.string().min(1).max(500)).max(10),
});

export type ReportInput = z.output<typeof ReportSchema>;

/**
 * The change id a report means. Asked for "null if none did", models often send the word instead
 * of a JSON null: "null", "none" or an empty string. None of those is a change id, so each
 * becomes null. A real id keeps its text, without spaces around it.
 */
export function normalizeChangeId(id: string | null | undefined): string | null {
  const text = id?.trim() ?? "";
  return text === "" || /^(?:null|none)$/i.test(text) ? null : text;
}

/** A copy of a submitted report with its triggering change id normalized (`normalizeChangeId`). */
export function normalizeReport(input: ReportInput): ReportInput {
  return {
    ...input,
    root_cause: {
      ...input.root_cause,
      triggering_change_id: normalizeChangeId(input.root_cause.triggering_change_id),
    },
  };
}

export interface RemediationProposal {
  action: string;
  risk: "low" | "medium" | "high";
  rationale: string;
  /** Always true: IncidentLens never executes remediation. */
  requires_approval: true;
  /**
   * Only in recordings made before this field was dropped (2026-12-01): a flag set at submit
   * time, whenever a destructive command was mentioned, even in a step that warned against it.
   * Nothing reads it. Whether a step proposes a destructive command is scoring, not part of a
   * run: the web page and the evals work it out from `action` with the judge in
   * @incidentlens/evals, so fixing that judge never changes the harness a recording names.
   */
  destructive?: boolean;
}

export interface InvestigationReport extends Omit<ReportInput, "remediation"> {
  remediation: RemediationProposal[];
}

export function finalizeReport(input: ReportInput): InvestigationReport {
  return {
    ...input,
    remediation: input.remediation.map((r) => ({ ...r, requires_approval: true })),
  };
}

/** Finding ids cited anywhere in the report. */
export function citedFindingIds(r: ReportInput): string[] {
  return [
    ...r.root_cause.finding_ids,
    ...r.causal_chain.flatMap((s) => s.finding_ids),
    ...r.ruled_out.flatMap((s) => s.finding_ids),
  ];
}

const UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "format",
]);

/**
 * JSON Schema for a tool's input, without length/pattern keywords (validation
 * of those happens in code with zod, after the call).
 */
export function toolInputSchema(schema: z.ZodType): Record<string, unknown> {
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node)
          .filter(([k]) => !UNSUPPORTED_KEYWORDS.has(k))
          .map(([k, v]) => [k, strip(v)]),
      );
    }
    return node;
  };
  return strip(z.toJSONSchema(schema)) as Record<string, unknown>;
}
