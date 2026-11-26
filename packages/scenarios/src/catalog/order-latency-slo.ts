import { CPU_BASE, flat, POOLS, pg, poolMetrics, postgresMetrics } from "../topology.js";
import type { ScenarioDef } from "../types.js";
import { rampShape } from "./shapes.js";

const CANARY = "2.4.0";
const inventoryPool = POOLS["inventory-service"];

/**
 * A canary of inventory-service introduces an N+1 query pattern. Only the
 * canary pod is slow, so aggregate metrics look like a mild, noisy regression.
 */
export const orderLatencySlo: ScenarioDef = {
  id: "order-latency-slo",
  title: "Order placement latency SLO burn",
  difficulty: "hard",
  tags: ["latency", "checkout", "slo"],
  seed: 552_003,
  alert: {
    name: "OrderLatencySLOBurn",
    severity: "warning",
    service: "checkout-service",
    firedAt: 6,
    description:
      "The 1-hour burn rate of the order placement latency SLO (POST /checkout on checkout-service) is above its alerting threshold.",
  },
  window: { before: 45, after: 15 },
  changes: [
    {
      id: "chg-3906",
      at: -25,
      service: "payment-service",
      type: "config_change",
      summary:
        "Rotate payment provider API credentials (secret payprovider-api-key v12 to v13), rolling restart",
      attributes: { "k8s.secret.name": "payprovider-api-key" },
      restartRolloutMinutes: 3,
    },
    {
      id: "chg-5520",
      at: -1,
      service: "inventory-service",
      type: "deployment",
      version: CANARY,
      rolloutMinutes: 1,
      podFraction: 0.5,
      summary: `Canary deploy inventory-service v${CANARY}`,
    },
  ],
  faults: [
    {
      id: "n-plus-one",
      start: 0,
      target: { service: "inventory-service", version: CANARY },
      extraCalls: {
        call: pg(
          "inventory-db",
          "SELECT",
          "inventory_reservations",
          "SELECT id, sku, quantity, expires_at FROM inventory_reservations WHERE sku = $1 AND status = 'active'",
          3.2,
        ),
        count: 60,
      },
    },
    {
      // Consequence of the extra query load, felt by every caller of the database.
      id: "db-load",
      start: 0,
      ramp: 3,
      target: { service: "inventory-service", peer: "inventory-db" },
      latency: { multiplier: 1.4 },
    },
  ],
  logStreams: [
    {
      service: "payment-service",
      severity: "WARN",
      message: "GC pause (G1 Evacuation Pause) {num:210-460}ms, heap {num:61-78}% after collection",
      perMinute: 1,
    },
  ],
  metrics: [
    {
      service: "inventory-service",
      name: "k8s.pod.cpu.utilization",
      unit: "1",
      kind: "gauge",
      perPod: true,
      shape: (_t, pod) => (pod?.version === CANARY ? 0.41 : CPU_BASE["inventory-service"]!),
      noise: 0.08,
    },
    ...poolMetrics("inventory-service", inventoryPool.pool, {
      max: flat(inventoryPool.max),
      used: (_t, pod) => (pod?.version === CANARY ? 9 : inventoryPool.used),
    }),
    ...postgresMetrics("inventory-db", {
      backends: flat(2 * inventoryPool.max + 3),
      cpu: rampShape(0, 3, 0.17, 0.64),
    }),
  ],
  groundTruth: {
    component: "inventory-service",
    acceptableComponents: ["inventory-service"],
    categories: ["deployment_regression"],
    triggeringChangeId: "chg-5520",
    description:
      "Canary deploy chg-5520 put inventory-service v2.4.0 on half of its pods. v2.4.0 runs about 60 extra 'SELECT ... FROM inventory_reservations' queries per reservation (an N+1 pattern), so reservations served by the canary pod are several times slower and checkout latency rises. inventory-db CPU climbs as a consequence.",
    keySignals: [
      "slow inventory-service spans correlate with service.version=2.4.0 (attribute comparison)",
      "traces through the canary pod show ~60 repeated SELECT inventory_reservations calls",
      "canary pod CPU and connection use are higher than the stable pod's",
      "inventory-db CPU rises after the canary starts (consequence, not cause)",
      "change chg-5520 one minute before onset",
    ],
    redHerrings: [
      "payment credential rotation chg-3906 at t-25 with a rolling restart",
      "payment-service GC pause WARN logs, steady before and after the incident",
    ],
  },
};
