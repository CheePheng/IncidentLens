import type { TokenUsage } from "./model.js";

/** Date the prices below were taken from Anthropic's published model table. */
export const PRICES_AS_OF = "2026-11-03";

export interface ModelPrice {
  /** USD per million tokens. */
  input: number;
  output: number;
  /** USD per million cache-read tokens; undefined when not known. */
  cacheRead?: number;
  /** Prompts above this many tokens use the long-prompt rates. */
  longPromptThreshold?: number;
  longInput?: number;
  longOutput?: number;
}

/** 5-minute cache writes cost 1.25x the input price. */
export const CACHE_WRITE_MULTIPLIER = 1.25;

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    longPromptThreshold: 100_000,
    longInput: 0.5,
    longOutput: 2.5,
  },
  // Workers AI, at the paid rate that applies above the free daily allocation
  // (Workers AI pricing page, 2026-11-26). Runs within the free allocation cost
  // nothing; their neuron usage is reported separately.
  "@cf/google/gemma-4-26b-a4b-it": { input: 0.1, output: 0.3 },
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { input: 0.351, output: 0.555 },
};

export interface Cost {
  usd: number;
  /** False when a price was unknown and that part of the usage is not included. */
  complete: boolean;
}

export function costOf(model: string, usage: TokenUsage): Cost {
  const price = MODEL_PRICES[model];
  if (!price) return { usd: 0, complete: usage.input_tokens + usage.output_tokens === 0 };
  const prompt =
    usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  const long = price.longPromptThreshold !== undefined && prompt > price.longPromptThreshold;
  const input = long ? (price.longInput ?? price.input) : price.input;
  const output = long ? (price.longOutput ?? price.output) : price.output;
  let usd =
    (usage.input_tokens * input +
      usage.output_tokens * output +
      usage.cache_creation_input_tokens * input * CACHE_WRITE_MULTIPLIER) /
    1e6;
  let complete = true;
  if (usage.cache_read_input_tokens > 0) {
    if (price.cacheRead === undefined) complete = false;
    else usd += (usage.cache_read_input_tokens * price.cacheRead) / 1e6;
  }
  return { usd, complete };
}
