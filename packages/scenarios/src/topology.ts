import type { CallDef, MetricDef, MetricShape, Topology } from "./types.js";

export const redis = (
  peer: string,
  operation: string,
  collection: string,
  median = 0.9,
): CallDef => ({
  type: "db",
  system: "redis",
  peer,
  operation,
  collection,
  statement: `${operation} ${collection}:?`,
  latency: { median, sigma: 0.35 },
});

export const pg = (
  peer: string,
  operation: string,
  collection: string,
  statement: string,
  median: number,
): CallDef => ({
  type: "db",
  system: "postgresql",
  peer,
  operation,
  collection,
  statement,
  latency: { median, sigma: 0.4 },
  namespace: peer.replace(/-db$/, ""),
});

/**
 * The default simulated environment: a small online shop. Every scenario starts
 * from a fresh copy of this topology and may adjust it.
 */
export function defaultTopology(): Topology {
  return {
    environment: "shop-prod",
    zones: ["us-east-1a", "us-east-1b", "us-east-1c"],
    services: [
      {
        name: "web-frontend",
        replicas: 3,
        version: "4.12.0",
        language: "nodejs",
        memoryBytes: 310e6,
      },
      { name: "api-gateway", replicas: 3, version: "2.7.3", language: "go", memoryBytes: 120e6 },
      { name: "auth-service", replicas: 2, version: "1.19.2", language: "go", memoryBytes: 95e6 },
      {
        name: "catalog-service",
        replicas: 3,
        version: "5.3.1",
        language: "java",
        memoryBytes: 780e6,
      },
      {
        name: "recommendation-service",
        replicas: 2,
        version: "0.31.0",
        language: "python",
        memoryBytes: 540e6,
      },
      {
        name: "cart-service",
        replicas: 2,
        version: "2.2.0",
        language: "dotnet",
        memoryBytes: 260e6,
      },
      {
        name: "checkout-service",
        replicas: 3,
        version: "3.8.2",
        language: "java",
        memoryBytes: 690e6,
      },
      {
        name: "inventory-service",
        replicas: 2,
        version: "2.3.4",
        language: "go",
        memoryBytes: 110e6,
      },
      {
        name: "payment-service",
        replicas: 3,
        version: "6.1.0",
        language: "java",
        memoryBytes: 720e6,
      },
      {
        name: "fulfillment-worker",
        replicas: 2,
        version: "1.4.7",
        language: "python",
        memoryBytes: 410e6,
      },
    ],
    entrypoints: {
      "web-frontend:GET /": 10,
      "web-frontend:GET /product/{id}": 16,
      "web-frontend:GET /cart": 7,
      "web-frontend:POST /checkout": 10,
    },
    operations: [
      // web-frontend
      {
        service: "web-frontend",
        name: "GET /",
        kind: "server",
        method: "GET",
        route: "/",
        latency: { median: 22, sigma: 0.3 },
        steps: [
          {
            call: {
              type: "service",
              op: "api-gateway:GET /api/recommendations",
              timeoutMs: 1500,
              optional: true,
            },
          },
        ],
      },
      {
        service: "web-frontend",
        name: "GET /product/{id}",
        kind: "server",
        method: "GET",
        route: "/product/{id}",
        latency: { median: 18, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "api-gateway:GET /api/products/{id}", timeoutMs: 5000 } },
          {
            call: {
              type: "service",
              op: "api-gateway:GET /api/recommendations",
              timeoutMs: 1500,
              optional: true,
            },
          },
        ],
      },
      {
        service: "web-frontend",
        name: "GET /cart",
        kind: "server",
        method: "GET",
        route: "/cart",
        latency: { median: 14, sigma: 0.3 },
        steps: [{ call: { type: "service", op: "api-gateway:GET /api/cart", timeoutMs: 3000 } }],
      },
      {
        service: "web-frontend",
        name: "POST /checkout",
        kind: "server",
        method: "POST",
        route: "/checkout",
        latency: { median: 16, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "api-gateway:POST /api/checkout", timeoutMs: 12000 } },
        ],
      },
      // api-gateway
      {
        service: "api-gateway",
        name: "GET /api/products/{id}",
        kind: "server",
        method: "GET",
        route: "/api/products/{id}",
        latency: { median: 2.5, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "catalog-service:GET /products/{id}", timeoutMs: 3000 } },
        ],
      },
      {
        service: "api-gateway",
        name: "GET /api/recommendations",
        kind: "server",
        method: "GET",
        route: "/api/recommendations",
        latency: { median: 2, sigma: 0.3 },
        steps: [
          {
            call: {
              type: "service",
              op: "recommendation-service:GET /recommendations",
              timeoutMs: 1000,
            },
          },
        ],
      },
      {
        service: "api-gateway",
        name: "GET /api/cart",
        kind: "server",
        method: "GET",
        route: "/api/cart",
        latency: { median: 2, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "auth-service:POST /auth/verify", timeoutMs: 500 } },
          { call: { type: "service", op: "cart-service:GET /cart", timeoutMs: 1500 } },
        ],
      },
      {
        service: "api-gateway",
        name: "POST /api/checkout",
        kind: "server",
        method: "POST",
        route: "/api/checkout",
        latency: { median: 3, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "auth-service:POST /auth/verify", timeoutMs: 500 } },
          { call: { type: "service", op: "checkout-service:POST /checkout", timeoutMs: 10000 } },
        ],
      },
      // auth-service
      {
        service: "auth-service",
        name: "POST /auth/verify",
        kind: "server",
        method: "POST",
        route: "/auth/verify",
        latency: { median: 1.8, sigma: 0.3 },
        steps: [{ call: redis("session-cache", "GET", "session") }],
      },
      // catalog-service
      {
        service: "catalog-service",
        name: "GET /products/{id}",
        kind: "server",
        method: "GET",
        route: "/products/{id}",
        latency: { median: 6, sigma: 0.35 },
        steps: [
          {
            cacheAside: {
              lookup: redis("catalog-cache", "GET", "product"),
              onMiss: pg(
                "catalog-db",
                "SELECT",
                "products",
                "SELECT p.*, m.* FROM products p LEFT JOIN media m ON m.product_id = p.id WHERE p.id = $1",
                9,
              ),
              hitRatio: 0.95,
            },
          },
        ],
      },
      // recommendation-service
      {
        service: "recommendation-service",
        name: "GET /recommendations",
        kind: "server",
        method: "GET",
        route: "/recommendations",
        latency: { median: 14, sigma: 0.35 },
        steps: [{ call: redis("catalog-cache", "MGET", "product", 1.3) }],
      },
      // cart-service
      {
        service: "cart-service",
        name: "GET /cart",
        kind: "server",
        method: "GET",
        route: "/cart",
        latency: { median: 2.5, sigma: 0.3 },
        steps: [{ call: redis("cart-cache", "HGETALL", "cart") }],
      },
      // checkout-service
      {
        service: "checkout-service",
        name: "POST /checkout",
        kind: "server",
        method: "POST",
        route: "/checkout",
        latency: { median: 9, sigma: 0.3 },
        steps: [
          { call: { type: "service", op: "cart-service:GET /cart", timeoutMs: 1500 } },
          {
            call: {
              type: "service",
              op: "inventory-service:POST /inventory/reserve",
              timeoutMs: 2500,
            },
          },
          { call: { type: "service", op: "payment-service:POST /payments", timeoutMs: 6000 } },
          {
            call: {
              type: "produce",
              topic: "order-events",
              consumer: "fulfillment-worker:order-events process",
            },
          },
        ],
      },
      // inventory-service
      {
        service: "inventory-service",
        name: "POST /inventory/reserve",
        kind: "server",
        method: "POST",
        route: "/inventory/reserve",
        latency: { median: 3.5, sigma: 0.3 },
        steps: [
          {
            call: pg(
              "inventory-db",
              "SELECT",
              "inventory",
              "SELECT sku, available FROM inventory WHERE sku = ANY($1) FOR UPDATE",
              3,
            ),
          },
          {
            call: pg(
              "inventory-db",
              "UPDATE",
              "inventory",
              "UPDATE inventory SET available = available - $1 WHERE sku = $2",
              3.5,
            ),
          },
        ],
      },
      // payment-service
      {
        service: "payment-service",
        name: "POST /payments",
        kind: "server",
        method: "POST",
        route: "/payments",
        latency: { median: 11, sigma: 0.3 },
        steps: [
          {
            call: pg(
              "payments-db",
              "INSERT",
              "payments",
              "INSERT INTO payments (order_id, amount, currency, status) VALUES ($1, $2, $3, 'pending')",
              4.5,
            ),
          },
          {
            call: {
              type: "external",
              host: "api.payprovider.example",
              method: "POST",
              path: "/v1/charges",
              latency: { median: 170, sigma: 0.25 },
              timeoutMs: 2500,
              retries: 2,
            },
          },
          {
            call: pg(
              "payments-db",
              "UPDATE",
              "payments",
              "UPDATE payments SET status = $1, provider_ref = $2 WHERE order_id = $3",
              3.5,
            ),
          },
        ],
      },
      // fulfillment-worker
      {
        service: "fulfillment-worker",
        name: "order-events process",
        kind: "consumer",
        latency: { median: 18, sigma: 0.35 },
        retries: 3,
        steps: [
          {
            call: pg(
              "orders-db",
              "INSERT",
              "shipments",
              "INSERT INTO shipments (order_id, address_id, status) VALUES ($1, $2, 'created')",
              5,
            ),
          },
          {
            call: {
              type: "external",
              host: "api.shipping.example",
              method: "POST",
              path: "/v2/shipments",
              latency: { median: 110, sigma: 0.3 },
              timeoutMs: 3000,
              retries: 1,
            },
          },
        ],
      },
    ],
  };
}

export const flat =
  (v: number): MetricShape =>
  () =>
    v;

export interface PoolShapes {
  max: MetricShape;
  used: MetricShape;
  /** Defaults to max - used (HikariCP-style fixed-size pool). */
  idle?: MetricShape;
  pending?: MetricShape;
}

/** Per-pod connection pool metrics (OTel `db.client.connection.*`) for one pool. */
export function poolMetrics(service: string, poolName: string, s: PoolShapes): MetricDef[] {
  const pool = { "db.client.connection.pool.name": poolName };
  return [
    {
      service,
      name: "db.client.connection.count",
      unit: "{connection}",
      kind: "gauge",
      attributes: { ...pool, "db.client.connection.state": "used" },
      perPod: true,
      shape: s.used,
      noise: 0.2,
      cap: s.max,
      integer: true,
    },
    {
      service,
      name: "db.client.connection.count",
      unit: "{connection}",
      kind: "gauge",
      attributes: { ...pool, "db.client.connection.state": "idle" },
      perPod: true,
      shape: s.idle ?? ((t, pod) => Math.max(0, s.max(t, pod) - s.used(t, pod))),
      noise: 0.05,
      cap: s.max,
      integer: true,
    },
    {
      service,
      name: "db.client.connection.max",
      unit: "{connection}",
      kind: "gauge",
      attributes: pool,
      perPod: true,
      shape: s.max,
      integer: true,
    },
    {
      service,
      name: "db.client.connection.pending_requests",
      unit: "{request}",
      kind: "gauge",
      attributes: pool,
      perPod: true,
      shape: s.pending ?? flat(0),
      noise: 0.3,
      integer: true,
    },
  ];
}

export interface CacheShapes {
  used: MetricShape;
  max: MetricShape;
  evicted?: MetricShape;
  hits: MetricShape;
  misses: MetricShape;
  clients?: MetricShape;
}

/** Redis server metrics (OTel redis receiver names) for one cache instance. */
export function cacheMetrics(service: string, s: CacheShapes): MetricDef[] {
  return [
    {
      service,
      name: "redis.memory.used",
      unit: "By",
      kind: "gauge",
      shape: s.used,
      noise: 0.01,
      cap: s.max,
      integer: true,
    },
    { service, name: "redis.memory.max", unit: "By", kind: "gauge", shape: s.max, integer: true },
    {
      service,
      name: "redis.keys.evicted",
      unit: "{key}",
      kind: "sum",
      shape: s.evicted ?? flat(0),
      noise: 0.1,
      integer: true,
    },
    {
      service,
      name: "redis.keyspace.hits",
      unit: "{hit}",
      kind: "sum",
      shape: s.hits,
      noise: 0.08,
      integer: true,
    },
    {
      service,
      name: "redis.keyspace.misses",
      unit: "{miss}",
      kind: "sum",
      shape: s.misses,
      noise: 0.15,
      integer: true,
    },
    {
      service,
      name: "redis.clients.connected",
      unit: "{client}",
      kind: "gauge",
      shape: s.clients ?? flat(42),
      noise: 0.05,
      integer: true,
    },
  ];
}

/** Baseline pod CPU utilization (fraction of the CPU limit) per service. */
export const CPU_BASE: Readonly<Record<string, number>> = {
  "web-frontend": 0.31,
  "api-gateway": 0.18,
  "auth-service": 0.12,
  "catalog-service": 0.36,
  "recommendation-service": 0.42,
  "cart-service": 0.15,
  "checkout-service": 0.28,
  "inventory-service": 0.16,
  "payment-service": 0.26,
  "fulfillment-worker": 0.22,
};

/** Connection pools: service → pool name, size per pod, connections in use per pod. */
export const POOLS = {
  "payment-service": { pool: "payments-db", max: 50, used: 6 },
  "catalog-service": { pool: "catalog-db", max: 30, used: 4 },
  "inventory-service": { pool: "inventory-db", max: 30, used: 3 },
} as const;

/** Postgres server metrics for one database host. */
export function postgresMetrics(
  db: string,
  s: { backends: MetricShape; cpu: MetricShape; locks?: MetricShape },
): MetricDef[] {
  return [
    {
      service: db,
      name: "postgresql.database.locks",
      unit: "{lock}",
      kind: "gauge",
      shape: s.locks ?? flat(12),
      noise: 0.15,
      integer: true,
    },
    {
      service: db,
      name: "postgresql.backends",
      unit: "{connection}",
      kind: "gauge",
      shape: s.backends,
      noise: 0.02,
      integer: true,
    },
    {
      service: db,
      name: "system.cpu.utilization",
      unit: "1",
      kind: "gauge",
      shape: s.cpu,
      noise: 0.08,
    },
  ];
}

/** Baseline infrastructure metrics. Scenarios replace individual series to tell their story. */
export function defaultMetrics(topology: Topology): MetricDef[] {
  const metrics: MetricDef[] = [];
  const replicas = new Map(topology.services.map((s) => [s.name, s.replicas]));
  for (const s of topology.services) {
    metrics.push({
      service: s.name,
      name: "k8s.pod.cpu.utilization",
      unit: "1",
      kind: "gauge",
      perPod: true,
      shape: flat(CPU_BASE[s.name] ?? 0.2),
      noise: 0.08,
    });
    metrics.push({
      service: s.name,
      name: "k8s.pod.memory.working_set",
      unit: "By",
      kind: "gauge",
      perPod: true,
      shape: flat(s.memoryBytes),
      noise: 0.02,
      integer: true,
    });
  }

  for (const [service, p] of Object.entries(POOLS)) {
    metrics.push(...poolMetrics(service, p.pool, { max: flat(p.max), used: flat(p.used) }));
  }

  const cache = (service: string, used: number, max: number, opsPerMin: number, hitRatio: number) =>
    cacheMetrics(service, {
      used: flat(used),
      max: flat(max),
      hits: flat(opsPerMin * hitRatio),
      misses: flat(opsPerMin * (1 - hitRatio)),
    });
  metrics.push(...cache("catalog-cache", 2.31e9, 4.29e9, 52000, 0.95));
  metrics.push(...cache("session-cache", 0.41e9, 2.14e9, 9000, 0.99));
  metrics.push(...cache("cart-cache", 0.62e9, 2.14e9, 4200, 0.97));

  metrics.push({
    service: "kafka",
    name: "kafka.consumer_group.lag",
    unit: "{message}",
    kind: "gauge",
    attributes: { group: "fulfillment", topic: "order-events" },
    shape: flat(4),
    noise: 0.5,
    integer: true,
  });

  // Fixed-size pools hold `max` connections per pod; +3 for maintenance/replication.
  const backends = (service: keyof typeof POOLS) =>
    (replicas.get(service) ?? 1) * POOLS[service].max + 3;
  metrics.push(
    ...postgresMetrics("payments-db", {
      backends: flat(backends("payment-service")),
      cpu: flat(0.17),
    }),
  );
  metrics.push(
    ...postgresMetrics("catalog-db", {
      backends: flat(backends("catalog-service")),
      cpu: flat(0.22),
    }),
  );
  metrics.push(
    ...postgresMetrics("inventory-db", {
      backends: flat(backends("inventory-service")),
      cpu: flat(0.17),
    }),
  );
  metrics.push(...postgresMetrics("orders-db", { backends: flat(23), cpu: flat(0.15) }));
  return metrics;
}
