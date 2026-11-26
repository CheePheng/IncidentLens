import type { ScenarioDef } from "../types.js";

const NEW_VERSION = "3.9.0";

/**
 * A checkout-service release publishes OrderPlaced events with a new schema
 * that the fulfillment consumer cannot decode. Messages are retried, then
 * dead-lettered, and consumer lag grows. User-facing requests look healthy.
 */
export const fulfillmentDelay: ScenarioDef = {
  id: "fulfillment-delay",
  title: "Order fulfillment delayed",
  difficulty: "medium",
  tags: ["messaging", "errors", "fulfillment"],
  seed: 623_005,
  alert: {
    name: "FulfillmentConsumerLagHigh",
    severity: "warning",
    service: "fulfillment-worker",
    firedAt: 5,
    description:
      "Consumer group fulfillment is falling behind on topic order-events (lag above 100 messages and growing).",
  },
  window: { before: 45, after: 15 },
  adjustTopology: (topology) => {
    const op = topology.operations.find(
      (o) => o.service === "checkout-service" && o.name === "POST /checkout",
    );
    for (const step of op?.steps ?? []) {
      if ("call" in step && step.call.type === "produce") {
        step.call.messageAttributes = (version) => ({
          "event.type": "OrderPlaced",
          "event.schema.version": version === NEW_VERSION ? "4" : "3",
        });
      }
    }
  },
  changes: [
    {
      id: "chg-6188",
      at: -8,
      service: "fulfillment-worker",
      type: "scaling",
      summary: "HorizontalPodAutoscaler fulfillment-worker: maxReplicas 4 to 6",
      attributes: { "k8s.hpa.name": "fulfillment-worker" },
    },
    {
      id: "chg-6230",
      at: -1,
      service: "checkout-service",
      type: "deployment",
      version: NEW_VERSION,
      rolloutMinutes: 3,
      summary: `Deploy checkout-service v${NEW_VERSION}`,
    },
  ],
  faults: [
    {
      id: "undecodable-events",
      start: -1,
      target: {
        service: "fulfillment-worker",
        attribute: { key: "event.schema.version", equals: "4" },
      },
      error: {
        rate: 1,
        beforeSteps: true,
        message:
          "SerializationError: failed to decode OrderPlaced: field 'total': expected number, got string",
        type: "SerializationError",
      },
    },
    {
      id: "shipping-blip",
      start: -20,
      end: -15,
      target: { service: "fulfillment-worker", peer: "api.shipping.example" },
      latency: { multiplier: 3 },
      logs: [
        {
          severity: "WARN",
          message: "Slow response from {peer}: {num:320-980}ms",
          probability: 0.4,
        },
      ],
    },
  ],
  metrics: [
    {
      service: "kafka",
      name: "kafka.consumer_group.lag",
      unit: "{message}",
      kind: "gauge",
      attributes: { group: "fulfillment", topic: "order-events" },
      shape: (t) => (t < 0 ? 4 : 4 + 26 * t),
      noise: 0.1,
      integer: true,
    },
  ],
  groundTruth: {
    component: "checkout-service",
    acceptableComponents: ["checkout-service"],
    categories: ["deployment_regression", "data_or_schema_issue"],
    triggeringChangeId: "chg-6230",
    description:
      "Deploy chg-6230 rolled out checkout-service v3.9.0, which publishes OrderPlaced events with schema version 4 (total encoded as a string). fulfillment-worker cannot decode them: each message fails, is retried three times and then moved to the dead-letter topic, and consumer lag grows.",
    keySignals: [
      "fulfillment-worker consumer spans fail only for messages with event.schema.version=4",
      "SerializationError ERROR logs on fulfillment-worker; dead-letter WARN logs after 4 attempts",
      "kafka.consumer_group.lag for group fulfillment grows from onset",
      "checkout-service v3.9.0 rollout starts at onset (chg-6230)",
    ],
    redHerrings: [
      "HPA change chg-6188 on fulfillment-worker at t-8",
      "api.shipping.example latency blip from t-20 to t-15",
    ],
  },
};
