import { flat, POOLS, poolMetrics, postgresMetrics } from "../topology.js";
import type { ScenarioDef } from "../types.js";
import { stepShape } from "./shapes.js";

const { pool, max, used } = POOLS["payment-service"];
const NEW_MAX = 10;
const PODS = 3;
/** HikariCP connectionTimeout: how long a request waits for a connection before it fails. */
const CONNECTION_TIMEOUT_MS = 3000;

/**
 * A config change shrinks payment-service's database connection pool. Requests
 * queue for connections, checkout slows down and a fraction times out.
 */
export const checkoutLatency: ScenarioDef = {
  id: "checkout-latency",
  title: "Checkout latency elevated",
  difficulty: "medium",
  tags: ["latency", "checkout", "connection-pool"],
  seed: 441_701,
  alert: {
    name: "CheckoutLatencyHigh",
    severity: "critical",
    service: "web-frontend",
    firedAt: 5,
    description:
      "p95 latency of POST /checkout on web-frontend has been far above its normal level for 5 minutes.",
  },
  window: { before: 45, after: 15 },
  changes: [
    {
      id: "chg-4381",
      at: -14,
      service: "catalog-service",
      type: "deployment",
      version: "5.3.2",
      rolloutMinutes: 4,
      summary: "Deploy catalog-service v5.3.2",
    },
    {
      id: "chg-4402",
      at: -6,
      service: "web-frontend",
      type: "feature_flag",
      summary: "Enable flag checkout.expressPayButton for 10% of sessions",
      attributes: {
        "feature_flag.key": "checkout.expressPayButton",
        "feature_flag.variant": "on-10pct",
      },
    },
    {
      id: "chg-4417",
      at: -1,
      service: "payment-service",
      type: "config_change",
      summary:
        "Apply ConfigMap payment-service-config revision 38 (datasource tuning), rolling restart",
      attributes: { "k8s.configmap.name": "payment-service-config", "config.revision": "38" },
      restartRolloutMinutes: 1.5,
      startupLogs: [
        `HikariPool-1 - configuration: maximumPoolSize=${NEW_MAX} minimumIdle=${NEW_MAX} connectionTimeout=${CONNECTION_TIMEOUT_MS} idleTimeout=600000`,
        "HikariPool-1 - Starting...",
        "HikariPool-1 - Start completed.",
      ],
    },
  ],
  faults: [
    {
      id: "pool-wait",
      start: 0,
      ramp: 1,
      target: { service: "payment-service", peer: "payments-db" },
      latency: { add: { median: 900, sigma: 0.5 } },
      error: {
        rate: 0.035,
        message: `HikariPool-1 - Connection is not available, request timed out after ${CONNECTION_TIMEOUT_MS}ms.`,
        type: "java.sql.SQLTransientConnectionException",
        // The request that fails waited for the whole timeout, not for the usual queueing delay.
        timeoutMs: CONNECTION_TIMEOUT_MS,
      },
      logs: [
        {
          severity: "WARN",
          message: `HikariPool-1 - Connection is not available, request timed out after ${CONNECTION_TIMEOUT_MS}ms (total=${NEW_MAX}, active=${NEW_MAX}, idle=0, waiting={num:18-64})`,
          onlyOnError: true,
        },
      ],
    },
  ],
  logStreams: [
    {
      service: "auth-service",
      severity: "WARN",
      message:
        "JWKS refresh from https://idp.example/.well-known/jwks.json took {num:1100-1900}ms; serving cached keys",
      perMinute: 0.5,
    },
  ],
  metrics: [
    ...poolMetrics("payment-service", pool, {
      max: stepShape(0, max, NEW_MAX),
      used: stepShape(0, used, NEW_MAX),
      pending: stepShape(0, 0, 24),
    }),
    ...postgresMetrics("payments-db", {
      backends: stepShape(0, PODS * max + 3, PODS * NEW_MAX + 3),
      cpu: flat(0.17),
    }),
  ],
  groundTruth: {
    component: "payment-service",
    acceptableComponents: ["payment-service"],
    categories: ["configuration_change", "resource_exhaustion"],
    triggeringChangeId: "chg-4417",
    description:
      "Config change chg-4417 reduced payment-service's HikariCP maximumPoolSize from 50 to 10. After the rolling restart, payment requests queue for database connections (about 0.9 s extra per query) and some time out after 3 s with SQLTransientConnectionException, which slows checkout end to end.",
    keySignals: [
      "payment-service client spans to payments-db gain ~900 ms",
      "SQLTransientConnectionException 'Connection is not available, request timed out after 3000ms' on payment-service",
      "db.client.connection.max for pool payments-db drops from 50 to 10; used connections saturate; pending requests rise",
      "startup logs after the restart show maximumPoolSize=10",
      "payments-db postgresql.backends drops",
      "change chg-4417 one minute before onset",
    ],
    redHerrings: [
      "catalog-service deploy chg-4381 at t-14 (catalog is not on the checkout path)",
      "web-frontend flag chg-4402 at t-6",
      "steady auth-service WARN about slow JWKS refresh, present before and after the incident",
    ],
  },
};
