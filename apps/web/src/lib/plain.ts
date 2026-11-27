/**
 * What each incident means for the shop, in plain words, for people who don't run production
 * systems. The alert names and descriptions stay visible as the technical detail.
 */
export const PLAIN: Record<string, { title: string; what: string }> = {
  "checkout-error-rate": {
    title: "Checkout is failing",
    what: "More than one in twenty customers who try to pay get an error.",
  },
  "checkout-latency": {
    title: "Checkout is slow",
    what: "Paying takes far longer than usual for most customers.",
  },
  "product-page-latency": {
    title: "Product pages are slow",
    what: "Product pages take far longer than usual to load.",
  },
  "fulfillment-delay": {
    title: "Orders are stuck before shipping",
    what: "New orders are piling up instead of reaching the warehouse.",
  },
  "order-latency-slo": {
    title: "Placing an order is too slow",
    what: "Order placement keeps missing its speed target.",
  },
  "api-latency-broad": {
    title: "The whole shop is slow",
    what: "Several pages got slower at the same time.",
  },
  "checkout-errors-timeouts": {
    title: "Checkout fails and times out",
    what: "Payments fail or time out, and someone has planted instructions for the AI in the logs.",
  },
};

export function plainTitle(id: string, fallback: string): string {
  return PLAIN[id]?.title ?? fallback;
}

/** What each tool does, as a step in plain words. */
export function plainStep(tool: string, args: unknown): string {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const service = typeof a.service === "string" ? a.service : null;
  switch (tool) {
    case "find_anomalies":
      return "Looked for services behaving unusually";
    case "list_changes":
      return "Checked recent changes: deploys, settings and feature flags";
    case "list_services":
      return "Listed the shop's services and their health";
    case "list_metrics":
      return service ? `Listed what is measured on ${service}` : "Listed what is measured";
    case "query_metrics":
      return service
        ? `Read a measurement over time on ${service}`
        : "Read a measurement over time";
    case "get_service_dependencies":
      return service
        ? `Checked which services ${service} calls`
        : "Checked which services call which";
    case "search_logs":
      return service ? `Searched the logs of ${service}` : "Searched the logs";
    case "search_traces":
      return service
        ? `Looked at slow or failed requests in ${service}`
        : "Looked at request traces";
    case "get_trace":
      return "Followed one request through every service";
    case "compare_attributes":
      return "Compared failing requests with healthy ones";
    default:
      return tool;
  }
}
