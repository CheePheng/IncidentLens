import { cacheMetrics, flat, POOLS, poolMetrics, postgresMetrics } from "../topology.js";
import type { ScenarioDef } from "../types.js";
import { ramp, rampShape } from "./shapes.js";

const CACHE_MAX = 4.29e9;
const CACHE_USED = 2.31e9;
const CACHE_OPS = 52_000;
const catalogPool = POOLS["catalog-service"];

/**
 * A feature flag makes catalog-service store full media payloads in its cache.
 * The cache fills up over nine minutes, starts evicting, the hit ratio
 * collapses and the database behind it gets overloaded.
 */
export const productPageLatency: ScenarioDef = {
  id: "product-page-latency",
  title: "Product page latency elevated",
  difficulty: "medium",
  tags: ["latency", "cache", "catalog"],
  seed: 710_204,
  alert: {
    name: "ProductPageLatencyHigh",
    severity: "warning",
    service: "web-frontend",
    firedAt: 5,
    description:
      "p95 latency of GET /product/{id} on web-frontend has been far above its normal level for 5 minutes.",
  },
  window: { before: 45, after: 15 },
  changes: [
    {
      id: "chg-7044",
      at: -20,
      service: "recommendation-service",
      type: "deployment",
      version: "0.32.0",
      rolloutMinutes: 3,
      summary: "Deploy recommendation-service v0.32.0",
    },
    {
      id: "chg-7102",
      at: -9,
      service: "catalog-service",
      type: "feature_flag",
      summary: "Enable flag catalog.cacheFullMediaPayload for 100% of traffic",
      attributes: {
        "feature_flag.key": "catalog.cacheFullMediaPayload",
        "feature_flag.variant": "on",
      },
    },
  ],
  faults: [
    {
      id: "cache-evictions",
      start: 0,
      ramp: 2,
      target: { service: "catalog-service", peer: "catalog-cache" },
      cacheHitRatio: 0.35,
      latency: { multiplier: 1.6 },
    },
    {
      id: "db-overload",
      start: 0,
      ramp: 3,
      target: { service: "catalog-service", peer: "catalog-db" },
      latency: { multiplier: 4, add: { median: 40, sigma: 0.8 } },
      logs: [
        {
          severity: "WARN",
          message:
            "Slow query (threshold 100ms) on catalog-db took {num:120-900}ms: SELECT p.*, m.* FROM products p LEFT JOIN media m ON m.product_id = p.id WHERE p.id = $1",
          probability: 0.03,
        },
      ],
    },
  ],
  logStreams: [
    {
      service: "catalog-service",
      severity: "WARN",
      message: "CDN purge for /media/products/* returned HTTP 429, retrying in {num:5-30}s",
      perMinute: 0.4,
    },
  ],
  metrics: [
    ...cacheMetrics("catalog-cache", {
      max: flat(CACHE_MAX),
      used: rampShape(-9, 0, CACHE_USED, CACHE_MAX),
      evicted: (t) => (t < 0 ? 0 : ramp(t, 0, 2, 2_000, 21_000)),
      hits: (t) => CACHE_OPS * ramp(t, 0, 2, 0.95, 0.35),
      misses: (t) => CACHE_OPS * ramp(t, 0, 2, 0.05, 0.65),
    }),
    ...poolMetrics("catalog-service", catalogPool.pool, {
      max: flat(catalogPool.max),
      used: rampShape(0, 3, catalogPool.used, 27),
      pending: rampShape(0, 3, 0, 11),
    }),
    ...postgresMetrics("catalog-db", {
      backends: flat(3 * catalogPool.max + 3),
      cpu: rampShape(0, 3, 0.22, 0.86),
    }),
  ],
  groundTruth: {
    component: "catalog-cache",
    acceptableComponents: ["catalog-cache", "catalog-service"],
    categories: ["resource_exhaustion", "configuration_change"],
    triggeringChangeId: "chg-7102",
    description:
      "Flag chg-7102 (catalog.cacheFullMediaPayload) made catalog-service cache full media payloads. catalog-cache memory grew until it hit maxmemory at onset and Redis started evicting keys. The cache hit ratio fell from ~95% to ~35%, the misses overloaded catalog-db (latency up about 4x, CPU up, catalog-service pool saturated) and product pages slowed down.",
    keySignals: [
      "catalog-cache redis.memory.used climbs from t-9 and reaches redis.memory.max at onset",
      "redis.keys.evicted rises from zero at onset",
      "keyspace hit ratio drops from ~95% to ~35%; more catalog-db queries per request",
      "catalog-db query latency up about 4x and CPU up; catalog-db pool used/pending rise",
      "flag change chg-7102 nine minutes before onset",
    ],
    redHerrings: [
      "recommendation-service deploy chg-7044 at t-20",
      "catalog-service CDN purge HTTP 429 WARN logs, steady before and after the incident",
    ],
  },
};
