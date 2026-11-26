import type { ScenarioDef } from "../types.js";

/**
 * The external payment provider starts returning 503s. Retries hide most of
 * them, but a share of checkouts still fail. A checkout-service deploy a few
 * minutes earlier is a convenient but wrong explanation.
 */
export const checkoutErrorRate: ScenarioDef = {
  id: "checkout-error-rate",
  title: "Checkout error rate elevated",
  difficulty: "easy",
  tags: ["errors", "checkout", "third-party"],
  seed: 510_402,
  alert: {
    name: "CheckoutErrorRateHigh",
    severity: "critical",
    service: "web-frontend",
    firedAt: 4,
    description:
      "More than 5% of POST /checkout requests on web-frontend have failed for 3 minutes.",
  },
  window: { before: 45, after: 15 },
  changes: [
    {
      id: "chg-5104",
      at: -3,
      service: "checkout-service",
      type: "deployment",
      version: "3.9.0",
      // Pods switch at t-1, t+1 and t+3, so old and new versions both serve during the onset.
      rolloutMinutes: 6,
      summary: "Deploy checkout-service v3.9.0",
    },
  ],
  faults: [
    {
      id: "provider-503",
      start: 0,
      ramp: 1,
      target: { service: "payment-service", peer: "api.payprovider.example" },
      error: { rate: 0.55, message: "HTTP 503 Service Unavailable", type: "503", httpStatus: 503 },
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
  groundTruth: {
    component: "api.payprovider.example",
    acceptableComponents: ["api.payprovider.example", "payprovider", "payment provider"],
    categories: ["dependency_failure"],
    description:
      "The external payment provider api.payprovider.example began returning HTTP 503 for about 55% of charge attempts. payment-service retries twice, so roughly one in six payments still fails and the checkout returns an error. No internal change triggered it.",
    keySignals: [
      "payment-service client spans to api.payprovider.example fail with HTTP 503",
      "payment-service WARN logs 'Retrying POST https://api.payprovider.example/v1/charges'",
      "while the rollout is in progress, failed checkouts come from both the old (3.8.2) and new (3.9.0) checkout-service pods",
    ],
    redHerrings: [
      "checkout-service deploy chg-5104 (v3.9.0) at t-3, which coincides with the onset",
      "payment-service GC pause WARN logs, steady before and after the incident",
    ],
  },
};
