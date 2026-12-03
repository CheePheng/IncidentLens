import { CPU_BASE, defaultTopology } from "../topology.js";
import type { MetricDef, ScenarioDef } from "../types.js";
import { ramp } from "./shapes.js";

const ZONE = "us-east-1c";

const cpuOverrides: MetricDef[] = defaultTopology().services.map((s) => ({
  service: s.name,
  name: "k8s.pod.cpu.utilization",
  unit: "1",
  kind: "gauge",
  perPod: true,
  shape: (t, pod) => {
    const base = CPU_BASE[s.name] ?? 0.2;
    return pod?.zone === ZONE ? ramp(t, -1, 1, base, 0.93) : base;
  },
  noise: 0.08,
  cap: () => 1,
}));

/**
 * A batch job lands on the shared node pool in one availability zone and
 * starves co-located pods of CPU. Every service with a pod in that zone gets
 * slower, so the symptom looks broad and unrelated to any single service.
 */
export const apiLatencyBroad: ScenarioDef = {
  id: "api-latency-broad",
  title: "Latency elevated across several routes",
  difficulty: "hard",
  tags: ["latency", "infrastructure"],
  seed: 930_106,
  alert: {
    name: "FrontendLatencyHigh",
    severity: "warning",
    service: "web-frontend",
    firedAt: 5,
    description:
      "p95 latency of several web-frontend routes (GET /, GET /cart, GET /product/{id}) has been well above its normal level for 5 minutes.",
  },
  window: { before: 45, after: 15 },
  changes: [
    {
      id: "chg-9277",
      at: -4,
      service: "api-gateway",
      type: "config_change",
      summary: "Raise per-client rate limit for /api/products from 200 to 300 rps",
      attributes: { "config.key": "ratelimit.routes./api/products.rps" },
    },
    {
      id: "chg-9301",
      at: -1,
      service: "nightly-export",
      type: "infrastructure",
      summary:
        "CronJob analytics/nightly-export started job nightly-export-29371845 (parallelism 8)",
      attributes: {
        "k8s.namespace.name": "analytics",
        "k8s.cronjob.name": "nightly-export",
        "k8s.job.name": "nightly-export-29371845",
        "k8s.nodepool.name": "np-general",
        "cloud.availability_zone": ZONE,
      },
    },
  ],
  faults: [
    {
      id: "zone-cpu-contention",
      start: 0,
      ramp: 2,
      target: { zone: ZONE },
      latency: { multiplier: 4 },
    },
  ],
  metrics: cpuOverrides,
  groundTruth: {
    component: ZONE,
    acceptableComponents: [ZONE, "nightly-export", "analytics/nightly-export", "np-general"],
    // The mechanism is CPU saturation from a noisy neighbour, which reads as either category:
    // the shared nodes failed the pods on them, or the pods ran out of CPU.
    categories: ["infrastructure_failure", "resource_exhaustion"],
    triggeringChangeId: "chg-9301",
    description:
      "Job chg-9301 from CronJob analytics/nightly-export was scheduled onto the shared node pool np-general in us-east-1c and saturated the nodes' CPU. Every pod in that zone (one replica of each 3-replica service) slowed down about 4x, which raised p95 latency across many routes.",
    keySignals: [
      "slow server spans across several services share cloud.availability_zone=us-east-1c (attribute comparison)",
      "pods in us-east-1c run at ~93% CPU; pods in other zones are unchanged",
      "services with only two replicas (no pod in us-east-1c) are unaffected",
      "infrastructure change chg-9301 in us-east-1c one minute before onset",
    ],
    redHerrings: ["api-gateway rate-limit config change chg-9277 at t-4"],
  },
};
