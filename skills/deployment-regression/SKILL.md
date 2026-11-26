---
name: deployment-regression
description: How to decide whether a deployment, config change or feature flag caused an incident — and how to rule one out — using version splits, rollout timing and the scope of the change.
---

# Deployment or change regression

Changes are the most common cause of incidents and also the most common red
herring: something is always being deployed. Correlation in time is a reason to
look, not a conclusion.

## Line up the timeline

1. `list_changes` from at least an hour before the onset. Note each change's
   service, type, time and rollout details (pods, strategy, version).
2. Compare with anomaly onsets from `find_anomalies`. A cause precedes its
   effect; a rolling restart or rollout should show the effect growing as more
   pods switch over.

## Test a deployment

- **Version split**: `compare_attributes` (slow or errors) on the affected
  operation. A regression concentrates on `service.version` of the new
  release. `search_traces` filtered with `attributes: {"service.version": ...}`
  compares old and new directly.
- **Canary**: if only some pods run the new version, the symptom should affect
  only requests served by those pods.
- **Scope**: the changed service must be on the path of the failing or slow
  requests. A deploy of a service that the affected requests never call is a
  coincidence.
- **Counter-evidence**: if failures also come from pods still on the old
  version, or started before the rollout reached any pod, the deploy did not
  cause them.

## Test a config change or flag

Config changes do not change `service.version`, so look for:

- Startup or "configuration" log lines after a restart that show new values.
- Metrics that reflect the setting (pool sizes, limits, cache sizes).
- Behaviour that changes at the time the flag flipped, on the code path the
  flag controls.

## Effects can be indirect

A change in one service can break another: a producer publishing a new
message format, a client sending more queries, a job consuming shared
resources. Check what the changed component talks to.

## Report

Name the change id, what it changed, the mechanism that connects it to the
symptom, and the evidence (version split, timing, logs, metrics). Rolling back
or disabling the flag is a proposal for a human to approve.
