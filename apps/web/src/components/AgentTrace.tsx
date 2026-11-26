import type { RunRecording, SpanRecord } from "@incidentlens/agent";
import { compact, duration, int, usd } from "../lib/format.js";
import { Waterfall, type WaterfallRow } from "./Charts.js";
import { Card, Empty, Stat } from "./ui.js";

/** The agent's own trace: every model call and tool call as an OpenTelemetry span (GenAI conventions). */
export function AgentTrace({ recording }: { recording: RunRecording | null }) {
  if (!recording) return <Empty>The agent's trace is available once the run has finished.</Empty>;
  const spans = recording.result.trace.spans;
  const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
  if (!root) return <Empty>This run has no trace.</Empty>;
  const start = root.start;
  const end = root.end ?? Math.max(...spans.map((s) => s.end ?? s.start));
  const total = end - start;
  const children = spans.filter((s) => s !== root).sort((a, b) => a.start - b.start);
  const len = (s: SpanRecord) => (s.end ?? s.start) - s.start;
  const isChat = (s: SpanRecord) => s.attributes["gen_ai.operation.name"] === "chat";
  const chat = children.filter(isChat);
  const tools = children.filter((s) => s.attributes["gen_ai.operation.name"] === "execute_tool");
  const modelMs = chat.reduce((a, s) => a + len(s), 0);
  const toolMs = tools.reduce((a, s) => a + len(s), 0);
  const r = recording.result;
  const inputTokens =
    r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens;

  const rows: WaterfallRow[] = [
    {
      key: root.spanId,
      depth: 0,
      label: "investigation",
      offset: 0,
      duration: total,
      status: root.status === "error" ? "error" : "ok",
      tone: "muted",
    },
    ...children.map((s) => {
      const tokens = isChat(s)
        ? `${int(Number(s.attributes["gen_ai.usage.input_tokens"] ?? 0))} in / ${int(Number(s.attributes["gen_ai.usage.output_tokens"] ?? 0))} out`
        : String(s.attributes["incidentlens.call_id"] ?? "");
      return {
        key: s.spanId,
        depth: 1,
        label: isChat(s)
          ? `model turn ${s.attributes["incidentlens.turn"] ?? ""}`
          : String(s.attributes["gen_ai.tool.name"] ?? s.name),
        sublabel: tokens,
        offset: s.start - start,
        duration: len(s),
        status: s.status === "error" ? ("error" as const) : ("ok" as const),
        tone: isChat(s) ? 0 : 2,
      };
    }),
  ];

  return (
    <div className="space-y-4">
      <Card className="grid grid-cols-2 gap-4 p-4 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Wall time" value={duration(total)} />
        <Stat label="In model calls" value={duration(modelMs)} hint={`${chat.length} calls`} />
        <Stat label="In tools" value={duration(toolMs)} hint={`${tools.length} calls`} />
        <Stat label="Input tokens" value={compact(inputTokens)} />
        <Stat label="Output tokens" value={compact(r.usage.output_tokens)} />
        <Stat
          label={r.neurons ? "Neurons" : "Cost"}
          value={r.neurons ? int(r.neurons) : usd(r.costUsd)}
          hint={
            r.neurons
              ? `about ${usd(r.costUsd)} at the paid rate; free within the daily allowance`
              : undefined
          }
        />
      </Card>
      <Card className="p-4">
        <p className="mb-3 text-xs text-ink-3">
          Recorded with OpenTelemetry GenAI attributes (
          <span className="font-mono">gen_ai.operation.name</span>,{" "}
          <span className="font-mono">gen_ai.usage.*</span>,{" "}
          <span className="font-mono">gen_ai.tool.name</span>) and exportable as OTLP JSON.
        </p>
        <Waterfall
          rows={rows}
          total={total}
          legend={[
            { label: "model call", tone: 0 },
            { label: "tool call", tone: 2 },
          ]}
        />
      </Card>
    </div>
  );
}
