/**
 * IncidentLens on Cloudflare Workers.
 *
 * Static assets (the React app and the recorded investigations) are served
 * without running this script; only /api/* reaches it (`run_worker_first` in
 * wrangler.jsonc). On the Workers Free plan a request gets about 10 ms of CPU,
 * so the simulator, the MCP tools and the agent loop run in the visitor's
 * browser, and this Worker is a metered gateway to Workers AI.
 */
import { type ApiDeps, handleApi } from "./api.js";
import { apiError, visitorNetwork } from "./http.js";

export { Meter } from "./meter.js";

type RunAi = (model: string, input: unknown) => Promise<unknown>;

async function networkKey(network: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`rate:${network}`));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.split("/").filter(Boolean);
    // Only /api/* is routed to this script; everything else is a static asset.
    if (path[0] !== "api") return apiError(404, "not_found", "Not found.");

    const network = visitorNetwork(request.headers.get("cf-connecting-ip"));
    const meter = env.METER.get(env.METER.idFromName("global"));
    let rateKey: string | undefined;
    const deps: ApiDeps = {
      meter,
      ai: (model, input) => (env.AI.run as unknown as RunAi)(model, input),
      network,
      liveModels: (env.LIVE_MODELS ?? "gemma-4").split(",").map((s) => s.trim()),
      recorderKey: env.RECORDER_KEY,
      async rateLimit(kind) {
        rateKey ??= await networkKey(network);
        const limiter = kind === "run" ? env.RUN_LIMIT : env.AI_LIMIT;
        const { success } = await limiter.limit({ key: rateKey });
        return success;
      },
      aiTimeoutMs: 50_000,
    };
    try {
      return await handleApi(request, path.slice(1), deps);
    } catch (err) {
      console.error("api request failed", String(err));
      return apiError(500, "server_error", "Something went wrong. Please try again.");
    }
  },
} satisfies ExportedHandler<Env>;
