---
name: dependency-failure
description: How to recognise and confirm that a database, cache, message broker or third-party API is the source of an incident, and to tell a failing dependency from a caller that misuses it.
---

# Dependency failure

Uninstrumented dependencies (databases, caches, brokers, external APIs) appear
only through their callers' client spans and their own server metrics.

## Find the dependency

1. `get_service_dependencies` for the affected service. Edges to non-service
   callees (`callee_type` database, cache, messaging, external) with higher
   `error_rate` or `p95_ms` than in the previous window are candidates.
2. `search_traces` with `span_kind: "client"` and an attribute filter such as
   `{"server.address": "<host>"}` to see individual calls: status codes, error
   messages, durations.
3. `search_logs` for the host name, error codes or driver messages (connection
   refused, timeouts, lock timeouts, 5xx).

## Is it the dependency or the caller?

| Observation                                                                  | Points to                                     |
| ---------------------------------------------------------------------------- | --------------------------------------------- |
| Every caller of the dependency is affected                                   | the dependency                                |
| Only one caller is affected                                                  | that caller (its config, pool, query pattern) |
| The dependency's own metrics (CPU, connections, locks, memory) changed first | the dependency or work running on it          |
| The caller sends more or different requests than before                      | the caller                                    |
| Errors returned quickly with 5xx / unavailable                               | the dependency is rejecting work              |
| Waiting before the call starts, or pool timeouts                             | the caller's connection pool                  |

Check change events for the dependency itself (migrations, maintenance,
infrastructure) as well as for its callers.

## Third-party APIs

An external API failing without any internal change is a valid root cause.
Evidence: status codes from the provider on client spans, retries in logs, all
versions and pods of the caller affected equally, no internal change that
matches. Remediation (failover, circuit breaking, contacting the provider) is a
proposal for a human.

## Databases

Look for lock waits, lock timeouts, connection exhaustion, slow queries and
long-running maintenance or migrations. A rise in database CPU can be the
effect of more queries from a caller rather than the cause.
