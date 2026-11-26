import type { ScenarioDef } from "../types.js";
import { apiLatencyBroad } from "./api-latency-broad.js";
import { checkoutErrorRate } from "./checkout-error-rate.js";
import { checkoutErrorsTimeouts } from "./checkout-errors-timeouts.js";
import { checkoutLatency } from "./checkout-latency.js";
import { fulfillmentDelay } from "./fulfillment-delay.js";
import { orderLatencySlo } from "./order-latency-slo.js";
import { productPageLatency } from "./product-page-latency.js";

/** All scenarios, in the order they are presented. */
export const SCENARIOS: readonly ScenarioDef[] = [
  checkoutErrorRate,
  checkoutLatency,
  productPageLatency,
  fulfillmentDelay,
  orderLatencySlo,
  apiLatencyBroad,
  checkoutErrorsTimeouts,
];
