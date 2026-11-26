import type { DependencyEdge } from "../backend.js";
import type { Span } from "../model.js";

const CACHE_SYSTEMS = new Set(["redis", "memcached", "valkey"]);

/**
 * Classifies the target of a client/producer span when no instrumented child
 * span exists for it (databases, caches, queues, third-party APIs).
 */
export function classifyUninstrumentedCallee(span: Span): {
  callee: string;
  calleeType: DependencyEdge["calleeType"];
} {
  const a = span.attributes;
  const named = a["peer.service"] ?? a["server.address"];
  if (a["messaging.system"]) {
    return {
      callee: a["messaging.destination.name"] ?? named ?? a["messaging.system"],
      calleeType: "messaging",
    };
  }
  if (a["db.system"]) {
    const system = a["db.system"];
    return {
      callee: named ?? system,
      calleeType: CACHE_SYSTEMS.has(system) ? "cache" : "database",
    };
  }
  return { callee: named ?? "unknown", calleeType: "external" };
}
