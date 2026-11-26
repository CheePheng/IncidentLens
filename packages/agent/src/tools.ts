import { z } from "zod";
import type { ToolParam } from "./model.js";
import { ReportSchema, toolInputSchema } from "./report.js";

/** An investigation tool from an MCP server (or any other provider). */
export interface ExternalToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** From the tool's `readOnlyHint` annotation. Only read-only tools are given to the model. */
  readOnly: boolean;
}

export interface ToolCallOutcome {
  text: string;
  isError: boolean;
}

export interface ToolProvider {
  listTools(): Promise<ExternalToolSpec[]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallOutcome>;
}

export interface SkillProvider {
  list(): Promise<{ name: string; description: string }[]>;
  /** SKILL.md text, or undefined when there is no such skill. */
  read(name: string): Promise<string | undefined>;
}

// ---------------------------------------------------------------------------
// Internal tools: handled by the harness, never sent to a backend.
// ---------------------------------------------------------------------------

export const LoadSkillInput = z.strictObject({ name: z.string().min(1).max(64) });

export const UpdatePlanInput = z.strictObject({
  hypotheses: z
    .array(
      z.strictObject({
        statement: z.string().min(1).max(500),
        status: z.enum(["open", "supported", "rejected"]),
      }),
    )
    .max(10),
  next_steps: z.array(z.string().min(1).max(300)).max(10),
});

export const RecordFindingInput = z.strictObject({
  statement: z.string().min(1).max(1000).describe("One sentence: what this evidence shows"),
  call_id: z
    .string()
    .min(2)
    .max(10)
    .describe("Id of the tool result the quote comes from, e.g. C4"),
  quote: z
    .string()
    .min(4)
    .max(600)
    .describe("Exact text copied from that tool result (a short substring)"),
});

export const INTERNAL_TOOL_NAMES = [
  "load_skill",
  "update_plan",
  "record_finding",
  "submit_report",
] as const;
export type InternalToolName = (typeof INTERNAL_TOOL_NAMES)[number];

export function isInternalTool(name: string): name is InternalToolName {
  return (INTERNAL_TOOL_NAMES as readonly string[]).includes(name);
}

/** The only tools offered once a run closes its investigation tools near a limit (`finishNearLimit`). */
export const FINISH_TOOL_NAMES = ["record_finding", "submit_report"] as const;

/** The only tool offered on the last turn of a run that closed its tools. */
export const LAST_TURN_TOOL_NAMES = ["submit_report"] as const;

/** Tools whose results must never be cleared by server-side context editing. */
export const EVIDENCE_TOOLS = ["record_finding", "update_plan", "load_skill"];

export function internalToolParams(opts: { skills: string[]; strict: boolean }): ToolParam[] {
  const tools: ToolParam[] = [];
  if (opts.skills.length > 0) {
    tools.push({
      name: "load_skill",
      description: "Loads an investigation skill (a short method guide) by name.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string", enum: opts.skills } },
        required: ["name"],
        additionalProperties: false,
      },
    });
  }
  tools.push(
    {
      name: "update_plan",
      description:
        "Replaces your investigation plan: current hypotheses with their status, and next steps. Shown to the people following the investigation.",
      input_schema: toolInputSchema(UpdatePlanInput) as ToolParam["input_schema"],
    },
    {
      name: "record_finding",
      description:
        "Records a piece of evidence: a statement, the id of the tool result it comes from (C1, C2, ...), and an exact quote from that result. The quote is verified against the stored result; the response says whether it was verified and gives the finding id (F1, F2, ...) to cite in the report.",
      input_schema: toolInputSchema(RecordFindingInput) as ToolParam["input_schema"],
      strict: opts.strict,
    },
    {
      name: "submit_report",
      description:
        "Submits the final root cause report and ends the investigation. Every finding id cited must be a verified finding. Remediation steps are proposals that a human must approve.",
      input_schema: toolInputSchema(ReportSchema) as ToolParam["input_schema"],
      strict: opts.strict,
    },
  );
  return tools;
}
