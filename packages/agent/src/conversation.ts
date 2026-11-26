import type { MessageParam, ToolUseBlock } from "./model.js";

/** A tool call in the conversation, paired with its result. */
export interface ObservedCall {
  toolUseId: string;
  name: string;
  input: unknown;
  /** Harness call id (C1, C2, ...) for investigation tools. */
  callId?: string;
  text: string;
  isError: boolean;
}

/** Pairs every tool_use block with its tool_result, in conversation order. */
export function observedCalls(messages: readonly MessageParam[]): ObservedCall[] {
  const uses = new Map<string, ToolUseBlock>();
  const out: ObservedCall[] = [];
  for (const m of messages) {
    if (typeof m.content === "string" || !m.content) continue;
    for (const block of m.content) {
      if (block.type === "tool_use") uses.set(block.id, block as ToolUseBlock);
      if (block.type === "tool_result") {
        const use = uses.get(block.tool_use_id);
        if (!use) continue;
        const parts =
          typeof block.content === "string"
            ? [block.content]
            : (block.content ?? []).map((c) => (c.type === "text" ? c.text : ""));
        let callId: string | undefined;
        if (parts.length > 1 && parts[0]!.startsWith("call_id: ")) {
          callId = parts[0]!.slice("call_id: ".length).trim();
          parts.shift();
        }
        const call: ObservedCall = {
          toolUseId: use.id,
          name: use.name,
          input: use.input,
          text: parts.join("\n"),
          isError: block.is_error === true,
        };
        if (callId) call.callId = callId;
        out.push(call);
      }
    }
  }
  return out;
}

export function firstUserText(messages: readonly MessageParam[]): string {
  const first = messages.find((m) => m.role === "user");
  if (!first) return "";
  if (typeof first.content === "string") return first.content;
  return (first.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
}
