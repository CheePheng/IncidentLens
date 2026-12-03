/**
 * The gateway's HTTP API. The investigation harness runs in the browser (or the
 * CLI); this API meters and forwards its model calls to Workers AI.
 *
 *   GET  /api/status                 today's allowance, and what a visitor or recorder run reserves
 *   POST /api/runs                   reserve neurons for one live run → run id + token
 *   POST /api/ai/run                 one model call within a run (Bearer run token)
 *   POST /api/runs/<id>/finish       release the run's unused reservation
 *
 * Handlers take their dependencies as arguments so tests can drive them with
 * fakes; `index.ts` wires the real bindings.
 */
import {
  type ChatInput,
  type ChatResponse,
  findWorkersAiModel,
  isAllowanceError,
  neuronsFor,
  WORKERS_AI_MODELS,
} from "@incidentlens/agent/workers-ai";
import { apiError, json, readJson, secretsEqual } from "./http.js";
import type { BeginCallResult, MeterStatus, StartRunResult } from "./meter-store.js";
import { validateChatInput } from "./validate.js";

export interface MeterApi {
  status(network: string): Promise<MeterStatus>;
  startRun(opts: {
    network: string;
    model: string;
    scenario: string;
    recorder: boolean;
  }): Promise<StartRunResult>;
  beginCall(opts: { id: string; token: string; estimate: number }): Promise<BeginCallResult>;
  endCall(opts: {
    id: string;
    model: string;
    neurons: number;
  }): Promise<{ spent: number; reserved: number }>;
  finishRun(opts: { id: string; token: string }): Promise<boolean>;
}

export interface ApiDeps {
  meter: MeterApi;
  /** Runs one Workers AI chat request. */
  ai(modelId: string, input: ChatInput): Promise<unknown>;
  /** The visitor's network (see `visitorNetwork`); never stored as such. */
  network: string;
  /** Model keys visitors may use for live runs. Recorder runs may use any listed model. */
  liveModels: string[];
  /** Secret that marks a run as a recorder run (used to make the recorded demos). Unset: none. */
  recorderKey?: string | undefined;
  /** Burst limits per visitor; resolve false when the visitor is over the limit. */
  rateLimit(kind: "run" | "ai"): Promise<boolean>;
  aiTimeoutMs: number;
}

const SCENARIO_ID = /^[a-z0-9-]{1,48}$/;
const RUN_ID = /^run_[0-9a-f]{16}$/;

export async function handleApi(
  request: Request,
  path: string[],
  deps: ApiDeps,
): Promise<Response> {
  const route = path.join("/");
  if (route === "status" && request.method === "GET") return status(deps);
  if (route === "runs" && request.method === "POST") return startRun(request, deps);
  if (route === "ai/run" && request.method === "POST") return aiRun(request, deps);
  if (
    path[0] === "runs" &&
    path[2] === "finish" &&
    path.length === 3 &&
    request.method === "POST"
  ) {
    return finishRun(request, path[1]!, deps);
  }
  if (["status", "runs", "ai/run"].includes(route) || path[0] === "runs") {
    return apiError(405, "method_not_allowed", "Method not allowed.");
  }
  return apiError(404, "not_found", "No such endpoint.");
}

async function status(deps: ApiDeps): Promise<Response> {
  const s = await deps.meter.status(deps.network);
  return json({
    live: s,
    models: WORKERS_AI_MODELS.filter((m) => deps.liveModels.includes(m.key)).map((m) => ({
      key: m.key,
      id: m.id,
      label: m.label,
    })),
  });
}

async function isRecorder(request: Request, deps: ApiDeps): Promise<boolean> {
  const given = request.headers.get("x-incidentlens-recorder");
  return !!deps.recorderKey && !!given && (await secretsEqual(given, deps.recorderKey));
}

async function startRun(request: Request, deps: ApiDeps): Promise<Response> {
  const body = await readJson(request, 4 * 1024);
  if (!body.ok) return apiError(body.status, "invalid_request", body.message);
  const { model, scenario } = (body.value ?? {}) as { model?: unknown; scenario?: unknown };
  const recorder = await isRecorder(request, deps);
  if (request.headers.has("x-incidentlens-recorder") && !recorder) {
    return apiError(401, "unauthorized", "Unknown recorder key.");
  }
  const config = typeof model === "string" ? findWorkersAiModel(model) : undefined;
  if (!config || (!recorder && !deps.liveModels.includes(config.key))) {
    return apiError(400, "invalid_request", "Unknown or unavailable model.");
  }
  if (typeof scenario !== "string" || !SCENARIO_ID.test(scenario)) {
    return apiError(400, "invalid_request", "Unknown scenario.");
  }
  if (!recorder && !(await deps.rateLimit("run"))) {
    return apiError(429, "rate_limited", "Too many requests. Try again in a minute.");
  }
  const result = await deps.meter.startRun({
    network: deps.network,
    model: config.key,
    scenario,
    recorder,
  });
  if (!result.ok) {
    return apiError(result.code === "live_runs_off" ? 503 : 429, result.code, result.message);
  }
  return json(
    {
      run: {
        id: result.id,
        token: result.token,
        reserved: result.reserved,
        expiresAt: result.expiresAt,
      },
    },
    201,
  );
}

function bearer(request: Request): string | undefined {
  const m = /^Bearer ([0-9a-f]{48})$/.exec(request.headers.get("authorization") ?? "");
  return m?.[1];
}

async function aiRun(request: Request, deps: ApiDeps): Promise<Response> {
  const token = bearer(request);
  if (!token) return apiError(401, "unauthorized", "Missing run token.");
  const body = await readJson(request);
  if (!body.ok) return apiError(body.status, "invalid_request", body.message);
  const { run, model, input } = (body.value ?? {}) as {
    run?: unknown;
    model?: unknown;
    input?: unknown;
  };
  if (typeof run !== "string" || !RUN_ID.test(run))
    return apiError(400, "invalid_request", "Missing run id.");
  const config = typeof model === "string" ? findWorkersAiModel(model) : undefined;
  if (!config) return apiError(400, "invalid_request", "Unknown model.");
  const valid = validateChatInput(input, config);
  if (!valid.ok) return apiError(400, "invalid_request", valid.message);
  if (!(await deps.rateLimit("ai"))) {
    return apiError(429, "rate_limited", "Too many model calls. Try again in a minute.");
  }

  // A deliberately high estimate: about three characters per token, and the full reply length.
  const estimate = neuronsFor(
    config,
    Math.ceil(valid.promptChars / 3),
    valid.input.max_completion_tokens,
  );
  const begin = await deps.meter.beginCall({ id: run, token, estimate });
  if (!begin.ok) {
    const status = {
      unknown_run: 404,
      run_finished: 410,
      run_expired: 410,
      run_budget_exhausted: 429,
    }[begin.code];
    return apiError(status, begin.code, begin.message);
  }

  let response: ChatResponse;
  try {
    response = (await withTimeout(
      deps.ai(config.id, valid.input),
      deps.aiTimeoutMs,
    )) as ChatResponse;
  } catch (err) {
    if (err instanceof TimeoutError) {
      // The call may still run and be billed; count the estimate.
      await deps.meter.endCall({ id: run, model: config.key, neurons: estimate });
      return apiError(504, "model_timeout", "The model did not answer in time.");
    }
    if (isAllowanceError(err)) {
      return apiError(
        503,
        "allowance_used",
        "The account's free AI allowance is used up for today.",
      );
    }
    console.error("workers ai call failed", config.id, String(err));
    return apiError(502, "model_error", "The model call failed.");
  }

  const usage = response.usage ?? {};
  const neurons =
    typeof usage.neurons === "number"
      ? usage.neurons
      : neuronsFor(config, usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0);
  const meter = await deps.meter.endCall({ id: run, model: config.key, neurons });
  return json({ response: trimResponse(response), meter });
}

async function finishRun(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const token = bearer(request);
  if (!token || !RUN_ID.test(id)) return apiError(401, "unauthorized", "Missing run token.");
  const finished = await deps.meter.finishRun({ id, token });
  return finished
    ? json({ finished: true })
    : apiError(404, "unknown_run", "Unknown or finished run.");
}

/** Only the fields the client uses go back. */
function trimResponse(r: ChatResponse): ChatResponse {
  const out: ChatResponse = {};
  if (r.choices) {
    out.choices = r.choices.slice(0, 1).map((c) => ({
      finish_reason: c.finish_reason ?? null,
      message: { content: c.message?.content ?? null, tool_calls: c.message?.tool_calls ?? null },
    }));
  }
  if (typeof r.response === "string") out.response = r.response;
  if (r.tool_calls) out.tool_calls = r.tool_calls;
  if (r.usage) out.usage = r.usage;
  return out;
}

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
