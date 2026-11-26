export {
  type Anomaly,
  type AnomalyOptions,
  type AnomalySignal,
  findAnomalies,
} from "./analysis/anomalies.js";
export {
  type AttributeComparison,
  type AttributeValueDelta,
  type CompareAttributesOptions,
  compareAttributes,
  ERROR_ATTRIBUTE_KEYS,
} from "./analysis/attributes.js";
export { classifyUninstrumentedCallee } from "./analysis/dependencies.js";
export { LOG_TEMPLATE_RULES, logTemplate } from "./analysis/log-patterns.js";
export * from "./analysis/stats.js";
export { summarizeTrace, type TraceNode, type TraceSummary } from "./analysis/trace-tree.js";
export * from "./backend.js";
export * from "./errors.js";
export { type FaultInjectionOptions, withFaultInjection } from "./fault-injection.js";
export { MemoryTelemetryBackend } from "./memory/memory-backend.js";
export * from "./model.js";
