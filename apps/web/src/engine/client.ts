import type { InvestigationEvent } from "@incidentlens/agent";
import type {
  EngineMessage,
  EngineRequest,
  PreparedScenario,
  RunOutcome,
  RunRequest,
  ToolResult,
} from "./protocol.js";

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onEvent?: (e: InvestigationEvent) => void;
  onMeter?: (m: { spent: number; reserved: number }) => void;
};

/** A request without its id (distributes over the union, so each method keeps its fields). */
type Payload = EngineRequest extends infer R
  ? R extends EngineRequest
    ? Omit<R, "id">
    : never
  : never;

/** The page's handle on the engine worker (created on first use). */
class Engine {
  private worker: Worker | undefined;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();

  private get w(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./worker.ts", import.meta.url), {
        type: "module",
        name: "incidentlens-engine",
      });
      this.worker.onmessage = (ev: MessageEvent<EngineMessage>) => {
        const m = ev.data;
        const p = this.pending.get(m.id);
        if (!p) return;
        if (m.type === "event") p.onEvent?.(m.event);
        else if (m.type === "meter") p.onMeter?.({ spent: m.spent, reserved: m.reserved });
        else {
          this.pending.delete(m.id);
          if (m.type === "result") p.resolve(m.value);
          else p.reject(new Error(m.message));
        }
      };
      this.worker.onerror = (ev) => {
        for (const p of this.pending.values()) p.reject(new Error(ev.message || "engine failed"));
        this.pending.clear();
      };
    }
    return this.worker;
  }

  private send(
    payload: Payload,
    handlers: Omit<Pending, "resolve" | "reject"> = {},
  ): { id: number; promise: Promise<unknown> } {
    const id = ++this.seq;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...handlers });
    });
    this.w.postMessage({ ...payload, id } as EngineRequest);
    return { id, promise };
  }

  prepare(scenario: string): Promise<PreparedScenario> {
    return this.send({ method: "prepare", scenario }).promise as Promise<PreparedScenario>;
  }

  tool(scenario: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return this.send({ method: "tool", scenario, name, args }).promise as Promise<ToolResult>;
  }

  run(
    request: RunRequest,
    handlers: {
      onEvent: (e: InvestigationEvent) => void;
      onMeter?: (m: { spent: number; reserved: number }) => void;
    },
  ): { promise: Promise<RunOutcome>; cancel: () => void } {
    const { id, promise } = this.send({ method: "run", request }, handlers);
    return {
      promise: promise as Promise<RunOutcome>,
      cancel: () => {
        this.send({ method: "cancel", target: id });
      },
    };
  }
}

export const engine = new Engine();

/** Parses a tool result's JSON text, or returns null for errors and non-JSON output. */
export function parseToolJson<T = Record<string, unknown>>(r: ToolResult): T | null {
  if (r.isError) return null;
  try {
    return JSON.parse(r.text) as T;
  } catch {
    return null;
  }
}
