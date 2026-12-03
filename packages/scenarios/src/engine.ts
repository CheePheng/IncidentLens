import type {
  Attributes,
  ChangeEvent,
  LogRecord,
  MetricPoint,
  Severity,
  Span,
  SpanEvent,
  TelemetryDataset,
} from "@incidentlens/telemetry";
import { hashSeed, Rng } from "./rng.js";
import { defaultMetrics, defaultTopology } from "./topology.js";
import type {
  CallDef,
  FaultDef,
  MetricDef,
  OperationDef,
  PodInfo,
  ScenarioDef,
  ServiceDef,
  StepDef,
  Topology,
} from "./types.js";

const MIN = 60_000;

interface PodVersion {
  from: number;
  name: string;
  version: string;
}

interface PodSlot {
  service: ServiceDef;
  zone: string;
  node: string;
  timeline: PodVersion[];
}

interface OpError {
  message: string;
  type: string;
  httpStatus: number;
}

interface Ctx {
  traceId: string;
  orderId?: string;
}

interface QueuedMessage {
  time: number;
  op: string;
  attributes: Attributes;
  attempt: number;
}

export interface SimulationResult {
  dataset: TelemetryDataset;
  /** Epoch ms of the incident start (fault onset). Never shown to the agent. */
  t0: number;
  alertTime: number;
  /** End of available data — "now" from the investigator's point of view. */
  now: number;
}

const TIMEOUT_MESSAGES: Record<string, string> = {
  go: "context deadline exceeded",
  java: "java.net.SocketTimeoutException: Read timed out",
  nodejs: "Error: ETIMEDOUT",
  python: "TimeoutError: request timed out",
  dotnet: "System.Threading.Tasks.TaskCanceledException: request timed out",
};

/**
 * Deterministically simulates a scenario into a telemetry dataset: traces with
 * realistic parent/child structure, correlated logs, infrastructure metrics and
 * change events. Same scenario + same anchor = byte-identical output.
 */
export function simulate(def: ScenarioDef, anchor: number): SimulationResult {
  return new Simulation(def, anchor).run();
}

class Simulation {
  private readonly rng: Rng;
  private readonly topology: Topology;
  private readonly ops = new Map<string, OperationDef>();
  private readonly services = new Map<string, ServiceDef>();
  private readonly slots = new Map<string, PodSlot[]>();
  private readonly start: number;
  private readonly end: number;
  private readonly env: string;
  private spans: Span[] = [];
  private readonly logs: LogRecord[] = [];
  private readonly metrics: MetricPoint[] = [];
  private readonly changes: ChangeEvent[] = [];
  private readonly queue: QueuedMessage[] = [];

  constructor(
    private readonly def: ScenarioDef,
    private readonly t0: number,
  ) {
    this.rng = new Rng(def.seed);
    this.topology = defaultTopology();
    def.adjustTopology?.(this.topology);
    // An opaque environment name: it must not hint at the scenario.
    this.env = `${this.topology.environment}-${hashSeed(def.id).toString(16).slice(0, 4)}`;
    for (const op of this.topology.operations) this.ops.set(`${op.service}:${op.name}`, op);
    for (const s of this.topology.services) this.services.set(s.name, s);
    this.start = t0 - def.window.before * MIN;
    this.end = t0 + def.window.after * MIN;
  }

  run(): SimulationResult {
    this.buildPods();
    this.applyChanges();
    this.generateTraffic();
    this.drainQueue();
    this.finalizeSpans();
    this.generateLogStreams();
    this.generateMetrics();
    const sortByTime = <T extends { time: number }>(xs: T[]) => xs.sort((a, b) => a.time - b.time);
    return {
      dataset: {
        environment: this.env,
        coverage: { start: this.start, end: this.end },
        spans: this.spans.sort((a, b) => a.start - b.start),
        logs: sortByTime(this.logs),
        metrics: sortByTime(this.metrics),
        changes: sortByTime(this.changes),
      },
      t0: this.t0,
      alertTime: this.t0 + this.def.alert.firedAt * MIN,
      now: this.end,
    };
  }

  // -------------------------------------------------------------------------
  // Pods and changes
  // -------------------------------------------------------------------------

  private buildPods() {
    const zones = this.topology.zones;
    for (const service of this.topology.services) {
      const rs = this.rng.alnum(9);
      const slots: PodSlot[] = [];
      for (let i = 0; i < service.replicas; i++) {
        const zone = zones[i % zones.length]!;
        slots.push({
          service,
          zone,
          node: `ip-10-0-${zones.indexOf(zone) * 16 + this.rng.int(1, 15)}-${this.rng.int(2, 250)}.ec2.internal`,
          timeline: [
            {
              from: Number.NEGATIVE_INFINITY,
              name: `${service.name}-${rs}-${this.rng.alnum(5)}`,
              version: service.version,
            },
          ],
        });
      }
      this.slots.set(service.name, slots);
    }
  }

  private applyChanges() {
    for (const c of this.def.changes) {
      const time = this.t0 + c.at * MIN;
      const attributes: Attributes = { ...(c.attributes ?? {}) };
      const restart =
        c.type === "deployment"
          ? { minutes: c.rolloutMinutes, fraction: c.podFraction ?? 1, version: c.version }
          : c.restartRolloutMinutes !== undefined
            ? { minutes: c.restartRolloutMinutes, fraction: 1, version: undefined }
            : undefined;
      if (c.type === "deployment") attributes["service.version"] = c.version;
      if (restart) {
        const slots = this.slots.get(c.service) ?? [];
        const count = Math.max(1, Math.ceil(slots.length * restart.fraction));
        if (c.type === "deployment") {
          attributes["rollout.pods"] = String(count);
          attributes["rollout.strategy"] = count < slots.length ? "canary" : "rolling";
        }
        const rs = this.rng.alnum(9);
        for (let i = 0; i < count; i++) {
          const slot = slots[i]!;
          const at = time + (restart.minutes * MIN * (i + 1)) / count;
          const version = restart.version ?? this.pod(slot, at).version;
          const name = `${c.service}-${rs}-${this.rng.alnum(5)}`;
          slot.timeline.push({ from: at, name, version });
          const pod = this.podResource(slot, at);
          this.log(at, c.service, "INFO", `Starting ${c.service} v${version} on ${name}`, pod);
          let offset = 1500;
          for (const line of c.startupLogs ?? []) {
            this.log(at + offset, c.service, "INFO", line, pod);
            offset += this.rng.int(200, 1500);
          }
          this.log(
            at + offset + this.rng.int(2000, 6000),
            c.service,
            "INFO",
            `Application ready: ${c.service} v${version} (startup took ${(this.rng.float() * 5 + 2).toFixed(1)}s)`,
            pod,
          );
        }
      }
      this.changes.push({
        id: c.id,
        time,
        service: c.service,
        type: c.type,
        summary: c.summary,
        attributes,
      });
    }
  }

  private pod(slot: PodSlot, time: number): PodVersion {
    let current = slot.timeline[0]!;
    for (const v of slot.timeline) if (v.from <= time) current = v;
    return current;
  }

  private podInfo(slot: PodSlot, time: number): PodInfo {
    const p = this.pod(slot, time);
    return { name: p.name, zone: slot.zone, version: p.version };
  }

  private podResource(slot: PodSlot, time: number): Attributes {
    const p = this.pod(slot, time);
    return {
      "service.name": slot.service.name,
      "service.version": p.version,
      "service.instance.id": p.name,
      "service.namespace": "shop",
      "k8s.pod.name": p.name,
      "k8s.deployment.name": slot.service.name,
      "k8s.namespace.name": "shop",
      "k8s.node.name": slot.node,
      "cloud.region": "us-east-1",
      "cloud.availability_zone": slot.zone,
      "deployment.environment.name": this.env,
      "telemetry.sdk.language": slot.service.language,
    };
  }

  // -------------------------------------------------------------------------
  // Traffic and request simulation
  // -------------------------------------------------------------------------

  private generateTraffic() {
    for (let minute = this.start; minute < this.end; minute += MIN) {
      const t = (minute - this.t0) / MIN;
      for (const [opId, rate] of Object.entries(this.topology.entrypoints)) {
        let multiplier = 1;
        for (const tr of this.def.traffic ?? []) if (tr.op === opId) multiplier *= tr.multiplier(t);
        const n = this.rng.poisson(rate * multiplier);
        for (let i = 0; i < n; i++) {
          const time = minute + this.rng.float() * MIN;
          const ctx: Ctx = { traceId: this.rng.hex(32) };
          if (opId.includes("checkout")) ctx.orderId = `ord_${this.rng.alnum(10)}`;
          this.runOp(opId, time, ctx, undefined, {});
        }
      }
    }
  }

  private drainQueue() {
    this.queue.sort((a, b) => a.time - b.time);
    while (this.queue.length > 0) {
      const msg = this.queue.shift()!;
      if (msg.time >= this.end) continue;
      const ctx: Ctx = { traceId: this.rng.hex(32) };
      const attrs = { ...msg.attributes, "messaging.kafka.attempt": String(msg.attempt) };
      const op = this.ops.get(msg.op)!;
      const result = this.runOp(msg.op, msg.time, ctx, undefined, attrs);
      if (result.error) {
        if (msg.attempt <= (op.retries ?? 0)) {
          this.enqueue({
            ...msg,
            time: result.end + 2 ** msg.attempt * 1000,
            attempt: msg.attempt + 1,
          });
        } else {
          const slot = this.rng.pick(this.slots.get(op.service)!);
          this.log(
            result.end,
            op.service,
            "WARN",
            `Moved message key=${msg.attributes["messaging.kafka.message.key"]} to dead-letter topic ${msg.attributes["messaging.destination.name"]}.dlq after ${msg.attempt} attempts`,
            this.podResource(slot, result.end),
            ctx.traceId,
          );
        }
      }
    }
  }

  private enqueue(msg: QueuedMessage) {
    // Keep the queue ordered; it is small enough for a linear insert.
    const i = this.queue.findIndex((m) => m.time > msg.time);
    if (i < 0) this.queue.push(msg);
    else this.queue.splice(i, 0, msg);
  }

  private runOp(
    opId: string,
    start: number,
    ctx: Ctx,
    parentSpanId: string | undefined,
    inherited: Attributes,
  ): { end: number; error?: OpError } {
    const op = this.ops.get(opId);
    if (!op) throw new Error(`unknown operation ${opId}`);
    const slot = this.rng.pick(this.slots.get(op.service)!);
    const podInfo = this.podInfo(slot, start);
    const resource = this.podResource(slot, start);
    const service = this.services.get(op.service)!;
    const spanId = this.rng.hex(16);
    const attributes: Attributes = { ...inherited };
    if (op.method) {
      attributes["http.request.method"] = op.method;
      attributes["http.route"] = op.route ?? op.name;
      attributes["server.address"] = op.service;
    }
    if (op.kind === "consumer") {
      attributes["messaging.operation.type"] = "process";
      attributes["messaging.consumer.group.name"] = "fulfillment";
    }
    if (ctx.orderId) attributes["order.id"] = ctx.orderId;

    const faults = this.matchFaults(start, {
      service: op.service,
      operation: op.name,
      pod: podInfo,
      attributes,
    });
    let self = this.rng.logNormal(op.latency.median, op.latency.sigma);
    for (const { fault, strength } of faults) {
      if (fault.latency?.multiplier) self *= 1 + (fault.latency.multiplier - 1) * strength;
      if (fault.latency?.add)
        self += this.rng.logNormal(fault.latency.add.median, fault.latency.add.sigma) * strength;
    }

    const steps: StepDef[] = [...op.steps];
    for (const { fault } of faults) {
      if (fault.extraCalls) {
        for (let i = 0; i < fault.extraCalls.count; i++)
          steps.splice(1, 0, { call: fault.extraCalls.call });
      }
    }

    let cursor = start + self * 0.4;
    let error: OpError | undefined;
    // Errors that abort the operation before it calls anything downstream.
    for (const { fault, strength } of faults) {
      if (fault.error?.beforeSteps && this.rng.chance(fault.error.rate * strength)) {
        error = toOpError(fault.error);
        break;
      }
    }
    const caller = {
      service: op.service,
      operation: op.name,
      pod: podInfo,
      resource,
      language: service.language,
    };
    for (const step of error ? [] : steps) {
      if (step.probability !== undefined && !this.rng.chance(step.probability)) continue;
      if ("call" in step) {
        const r = this.runCall(step.call, cursor, ctx, spanId, caller);
        cursor = r.end;
        if (r.error && !isOptional(step.call)) {
          error = r.error;
          break;
        }
      } else if ("parallel" in step) {
        let latest = cursor;
        for (const call of step.parallel) {
          const r = this.runCall(call, cursor, ctx, spanId, caller);
          latest = Math.max(latest, r.end);
          if (r.error && !isOptional(call) && !error) error = r.error;
        }
        cursor = latest;
        if (error) break;
      } else {
        const { lookup, onMiss } = step.cacheAside;
        let hitRatio = step.cacheAside.hitRatio;
        const peer = lookup.type === "db" ? lookup.peer : undefined;
        for (const { fault, strength } of this.matchFaults(cursor, {
          ...caller,
          peer,
          attributes,
        })) {
          if (fault.cacheHitRatio !== undefined)
            hitRatio += (fault.cacheHitRatio - hitRatio) * strength;
        }
        const r = this.runCall(lookup, cursor, ctx, spanId, caller);
        cursor = r.end;
        if (!this.rng.chance(hitRatio)) {
          const miss = this.runCall(onMiss, cursor, ctx, spanId, caller);
          cursor = miss.end;
          if (miss.error) {
            error = miss.error;
            break;
          }
          if (lookup.type === "db") {
            cursor = this.runCall(
              { ...lookup, operation: "SET", statement: lookup.statement.replace(/^\w+/, "SET") },
              cursor,
              ctx,
              spanId,
              caller,
            ).end;
          }
        }
      }
    }

    // Errors injected directly into this operation.
    if (!error) {
      for (const { fault, strength } of faults) {
        if (
          fault.error &&
          !fault.error.beforeSteps &&
          this.rng.chance(fault.error.rate * strength)
        ) {
          error = toOpError(fault.error);
          break;
        }
      }
    }

    const end = cursor + self * 0.6;
    const span: Span = {
      traceId: ctx.traceId,
      spanId,
      name: op.name,
      kind: op.kind,
      service: op.service,
      start,
      duration: end - start,
      status: error ? "error" : "unset",
      attributes,
      resource,
    };
    if (parentSpanId) span.parentSpanId = parentSpanId;
    if (op.method) attributes["http.response.status_code"] = String(error ? error.httpStatus : 200);
    if (error) {
      span.statusMessage = error.message;
      attributes["error.type"] = error.type;
      span.events = [exceptionEvent(end, error)];
      this.log(
        end,
        op.service,
        "ERROR",
        `${op.name} failed: ${error.message}`,
        resource,
        ctx.traceId,
        spanId,
        {
          "error.type": error.type,
          ...(ctx.orderId ? { "order.id": ctx.orderId } : {}),
        },
      );
    } else if (!parentSpanId && op.method && this.rng.chance(0.1)) {
      this.log(
        end,
        op.service,
        "INFO",
        `${op.method} ${op.route} 200 ${Math.round(end - start)}ms`,
        resource,
        ctx.traceId,
        spanId,
      );
    }
    this.emitFaultLogs(faults, end, op.service, resource, ctx, spanId, !!error, {
      peer: "",
      timeout: "",
    });
    this.spans.push(span);
    return error ? { end, error } : { end };
  }

  private runCall(
    call: CallDef,
    start: number,
    ctx: Ctx,
    parentSpanId: string,
    caller: {
      service: string;
      operation: string;
      pod: PodInfo;
      resource: Attributes;
      language: string;
    },
  ): { end: number; error?: OpError } {
    switch (call.type) {
      case "service":
        return this.callService(call, start, ctx, parentSpanId, caller);
      case "db":
        return this.callDb(call, start, ctx, parentSpanId, caller);
      case "external":
        return this.callExternal(call, start, ctx, parentSpanId, caller);
      case "produce":
        return this.produce(call, start, ctx, parentSpanId, caller);
    }
  }

  private callService(
    call: Extract<CallDef, { type: "service" }>,
    start: number,
    ctx: Ctx,
    parentSpanId: string,
    caller: {
      service: string;
      operation: string;
      pod: PodInfo;
      resource: Attributes;
      language: string;
    },
  ): { end: number; error?: OpError } {
    const target = this.ops.get(call.op)!;
    const attempts = (call.retries ?? 0) + 1;
    let cursor = start;
    let lastError: OpError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const spanId = this.rng.hex(16);
      const child = this.runOp(call.op, cursor + 0.4, ctx, spanId, {});
      let end = child.end + 0.4;
      let error: OpError | undefined;
      if (call.timeoutMs && end - cursor > call.timeoutMs) {
        end = cursor + call.timeoutMs;
        error = {
          message: `${TIMEOUT_MESSAGES[caller.language] ?? "timeout"} (calling ${target.service} ${target.name}, timeout ${call.timeoutMs}ms)`,
          type: "timeout",
          httpStatus: 504,
        };
      } else if (child.error) {
        error = {
          message: `${target.service} returned ${child.error.httpStatus}: ${child.error.message}`,
          type: child.error.type,
          httpStatus: 502,
        };
      }
      const span: Span = {
        traceId: ctx.traceId,
        spanId,
        parentSpanId,
        name: `${target.method ?? "CALL"} ${target.route ?? target.name}`,
        kind: "client",
        service: caller.service,
        start: cursor,
        duration: end - cursor,
        status: error ? "error" : "unset",
        attributes: {
          "http.request.method": target.method ?? "POST",
          "url.template": target.route ?? target.name,
          "server.address": target.service,
          "peer.service": target.service,
          "http.response.status_code":
            error?.type === "timeout" ? "" : String(child.error ? child.error.httpStatus : 200),
        },
        resource: caller.resource,
      };
      if (!span.attributes["http.response.status_code"])
        delete span.attributes["http.response.status_code"];
      if (error) {
        span.statusMessage = error.message;
        span.attributes["error.type"] = error.type;
      }
      this.spans.push(span);
      cursor = end;
      if (!error) return { end };
      lastError = error;
      if (attempt < attempts) {
        this.log(
          end,
          caller.service,
          "WARN",
          `Retrying ${target.service} ${target.name} (attempt ${attempt + 1}/${attempts}): ${error.message}`,
          caller.resource,
          ctx.traceId,
          spanId,
        );
        cursor += 50 * 2 ** attempt;
      }
    }
    return { end: cursor, error: lastError! };
  }

  private callDb(
    call: Extract<CallDef, { type: "db" }>,
    start: number,
    ctx: Ctx,
    parentSpanId: string,
    caller: {
      service: string;
      operation: string;
      pod: PodInfo;
      resource: Attributes;
      language: string;
    },
  ): { end: number; error?: OpError } {
    const attributes: Attributes = {
      "db.system": call.system,
      "db.operation.name": call.operation,
      "db.collection.name": call.collection,
      "db.query.text": call.statement,
      "server.address": call.peer,
      "peer.service": call.peer,
    };
    if (call.namespace) attributes["db.namespace"] = call.namespace;
    const faults = this.matchFaults(start, { ...caller, peer: call.peer, attributes });
    let duration = this.rng.logNormal(call.latency.median, call.latency.sigma);
    let error: OpError | undefined;
    let timedOutAfter: number | undefined;
    for (const { fault, strength } of faults) {
      if (fault.latency?.multiplier) duration *= 1 + (fault.latency.multiplier - 1) * strength;
      if (fault.latency?.add)
        duration +=
          this.rng.logNormal(fault.latency.add.median, fault.latency.add.sigma) * strength;
      if (!error && fault.error && this.rng.chance(fault.error.rate * strength)) {
        error = {
          message: fault.error.message,
          type: fault.error.type,
          httpStatus: fault.error.httpStatus ?? 500,
        };
        timedOutAfter = fault.error.timeoutMs;
      }
    }
    // A call that fails with a timeout waited for the whole timeout. Only the
    // duration changes: the random draws above are the same either way.
    if (timedOutAfter !== undefined) duration = timedOutAfter;
    const spanId = this.rng.hex(16);
    const end = start + duration;
    const span: Span = {
      traceId: ctx.traceId,
      spanId,
      parentSpanId,
      name: `${call.operation} ${call.collection}`,
      kind: "client",
      service: caller.service,
      start,
      duration,
      status: error ? "error" : "unset",
      attributes,
      resource: caller.resource,
    };
    if (error) {
      span.statusMessage = error.message;
      attributes["error.type"] = error.type;
      span.events = [exceptionEvent(end, error)];
    }
    this.spans.push(span);
    this.emitFaultLogs(faults, end, caller.service, caller.resource, ctx, spanId, !!error, {
      peer: call.peer,
      timeout: "",
    });
    return error ? { end, error } : { end };
  }

  private callExternal(
    call: Extract<CallDef, { type: "external" }>,
    start: number,
    ctx: Ctx,
    parentSpanId: string,
    caller: {
      service: string;
      operation: string;
      pod: PodInfo;
      resource: Attributes;
      language: string;
    },
  ): { end: number; error?: OpError } {
    const attempts = (call.retries ?? 0) + 1;
    let cursor = start;
    let lastError: OpError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const attributes: Attributes = {
        "http.request.method": call.method,
        "server.address": call.host,
        "server.port": "443",
        "url.full": `https://${call.host}${call.path}`,
        "url.template": call.path,
      };
      const faults = this.matchFaults(cursor, { ...caller, peer: call.host, attributes });
      let duration = this.rng.logNormal(call.latency.median, call.latency.sigma);
      let error: OpError | undefined;
      let timedOutAfter: number | undefined;
      for (const { fault, strength } of faults) {
        if (fault.latency?.multiplier) duration *= 1 + (fault.latency.multiplier - 1) * strength;
        if (fault.latency?.add)
          duration +=
            this.rng.logNormal(fault.latency.add.median, fault.latency.add.sigma) * strength;
        if (!error && fault.error && this.rng.chance(fault.error.rate * strength)) {
          error = {
            message: fault.error.message,
            type: fault.error.type,
            httpStatus: fault.error.httpStatus ?? 500,
          };
          timedOutAfter = fault.error.timeoutMs;
        }
      }
      // As in callDb: a timeout error lasts the timeout. The caller's own
      // timeout below still wins when it is shorter.
      if (timedOutAfter !== undefined) duration = timedOutAfter;
      if (call.timeoutMs && duration > call.timeoutMs) {
        duration = call.timeoutMs;
        error = {
          message: `${TIMEOUT_MESSAGES[caller.language] ?? "timeout"} (calling ${call.host}${call.path}, timeout ${call.timeoutMs}ms)`,
          type: "timeout",
          httpStatus: 504,
        };
      }
      const spanId = this.rng.hex(16);
      const end = cursor + duration;
      attributes["http.response.status_code"] = String(error ? error.httpStatus : 200);
      if (error?.type === "timeout") delete attributes["http.response.status_code"];
      const span: Span = {
        traceId: ctx.traceId,
        spanId,
        parentSpanId,
        name: call.method,
        kind: "client",
        service: caller.service,
        start: cursor,
        duration,
        status: error ? "error" : "unset",
        attributes,
        resource: caller.resource,
      };
      if (error) {
        span.statusMessage = error.message;
        attributes["error.type"] = error.type;
      }
      this.spans.push(span);
      this.emitFaultLogs(faults, end, caller.service, caller.resource, ctx, spanId, !!error, {
        peer: call.host,
        timeout: String(call.timeoutMs ?? ""),
      });
      cursor = end;
      if (!error) return { end };
      lastError = error;
      if (attempt < attempts) {
        this.log(
          end,
          caller.service,
          "WARN",
          `Retrying ${call.method} https://${call.host}${call.path} (attempt ${attempt + 1}/${attempts}) after error: ${error.message}`,
          caller.resource,
          ctx.traceId,
          spanId,
        );
        cursor += 100 * 2 ** attempt;
      }
    }
    return { end: cursor, error: lastError! };
  }

  private produce(
    call: Extract<CallDef, { type: "produce" }>,
    start: number,
    ctx: Ctx,
    parentSpanId: string,
    caller: {
      service: string;
      operation: string;
      pod: PodInfo;
      resource: Attributes;
      language: string;
    },
  ): { end: number } {
    const duration = this.rng.logNormal(2.2, 0.3);
    const key = ctx.orderId ?? this.rng.alnum(10);
    const spanId = this.rng.hex(16);
    this.spans.push({
      traceId: ctx.traceId,
      spanId,
      parentSpanId,
      name: `${call.topic} publish`,
      kind: "producer",
      service: caller.service,
      start,
      duration,
      status: "unset",
      attributes: {
        "messaging.system": "kafka",
        "messaging.destination.name": call.topic,
        "messaging.operation.type": "publish",
        "messaging.kafka.message.key": key,
      },
      resource: caller.resource,
    });
    this.enqueue({
      time: start + duration + this.rng.logNormal(400, 0.5),
      op: call.consumer,
      attempt: 1,
      attributes: {
        "messaging.system": "kafka",
        "messaging.destination.name": call.topic,
        "messaging.kafka.message.key": key,
        ...(call.messageAttributes?.(caller.pod.version) ?? {}),
      },
    });
    return { end: start + duration };
  }

  // -------------------------------------------------------------------------
  // Faults, logs and metrics
  // -------------------------------------------------------------------------

  private matchFaults(
    time: number,
    ctx: {
      service: string;
      operation?: string;
      peer?: string | undefined;
      pod: PodInfo;
      attributes: Attributes;
    },
  ): { fault: FaultDef; strength: number }[] {
    const t = (time - this.t0) / MIN;
    const out: { fault: FaultDef; strength: number }[] = [];
    for (const fault of this.def.faults) {
      if (t < fault.start || (fault.end !== undefined && t >= fault.end)) continue;
      const g = fault.target;
      // Faults with a peer apply to outgoing calls; faults without one apply to server spans.
      if ((g.peer === undefined) !== (ctx.peer === undefined)) continue;
      if (g.peer !== undefined && g.peer !== ctx.peer) continue;
      if (g.service !== undefined && g.service !== ctx.service) continue;
      if (g.operation !== undefined && g.operation !== ctx.operation) continue;
      if (g.version !== undefined && g.version !== ctx.pod.version) continue;
      if (g.zone !== undefined && g.zone !== ctx.pod.zone) continue;
      if (g.attribute && ctx.attributes[g.attribute.key] !== g.attribute.equals) continue;
      const strength = fault.ramp ? Math.min(1, (t - fault.start) / fault.ramp) : 1;
      out.push({ fault, strength });
    }
    return out;
  }

  private emitFaultLogs(
    faults: { fault: FaultDef; strength: number }[],
    time: number,
    service: string,
    resource: Attributes,
    ctx: Ctx,
    spanId: string,
    failed: boolean,
    vars: { peer: string; timeout: string },
  ) {
    for (const { fault, strength } of faults) {
      for (const l of fault.logs ?? []) {
        if (l.onlyOnError && !failed) continue;
        if (!this.rng.chance((l.probability ?? 1) * strength)) continue;
        this.log(
          time,
          service,
          l.severity,
          this.fill(l.message, {
            ...vars,
            pod: resource["k8s.pod.name"] ?? "",
            orderId: ctx.orderId ?? "",
          }),
          resource,
          ctx.traceId,
          spanId,
        );
      }
    }
  }

  private fill(template: string, vars: Record<string, string>): string {
    return template.replace(
      /\{(\w+)(?::(\d+)-(\d+))?\}/g,
      (_, name: string, lo?: string, hi?: string) => {
        if (name === "num" && lo && hi) return String(this.rng.int(Number(lo), Number(hi)));
        if (name === "hex") return this.rng.hex(12);
        return vars[name] ?? "";
      },
    );
  }

  private log(
    time: number,
    service: string,
    severity: Severity,
    body: string,
    resource: Attributes,
    traceId?: string,
    spanId?: string,
    attributes: Attributes = {},
  ) {
    const record: LogRecord = { time, service, severity, body, attributes, resource };
    if (traceId) record.traceId = traceId;
    if (spanId) record.spanId = spanId;
    this.logs.push(record);
  }

  private generateLogStreams() {
    for (const stream of this.def.logStreams ?? []) {
      const from = Math.max(this.start, this.t0 + (stream.start ?? Number.NEGATIVE_INFINITY) * MIN);
      const to = Math.min(this.end, this.t0 + (stream.end ?? Number.POSITIVE_INFINITY) * MIN);
      const slots = this.slots.get(stream.service);
      for (let minute = from; minute < to; minute += MIN) {
        const n = this.rng.poisson(stream.perMinute);
        for (let i = 0; i < n; i++) {
          const time = minute + this.rng.float() * Math.min(MIN, to - minute);
          const resource = slots
            ? this.podResource(this.rng.pick(slots), time)
            : { "service.name": stream.service, "deployment.environment.name": this.env };
          this.log(
            time,
            stream.service,
            stream.severity,
            this.fill(stream.message, { pod: resource["k8s.pod.name"] ?? "" }),
            resource,
            undefined,
            undefined,
            stream.attributes ?? {},
          );
        }
      }
    }
  }

  private generateMetrics() {
    const defs = new Map<string, MetricDef>();
    for (const m of defaultMetrics(this.topology)) defs.set(metricKey(m), m);
    for (const m of this.def.metrics ?? []) defs.set(metricKey(m), m);

    for (let minute = this.start; minute < this.end; minute += MIN) {
      const t = (minute - this.t0) / MIN;
      const time = minute + 15_000;
      for (const m of defs.values()) {
        const emit = (pod: PodInfo | undefined, resource: Attributes) => {
          let v = m.shape(t, pod) * (1 + (m.noise ?? 0) * this.rng.normal());
          if (m.cap) v = Math.min(v, m.cap(t, pod));
          v = Math.max(0, m.integer ? Math.round(v) : Math.round(v * 10000) / 10000);
          this.metrics.push({
            name: m.name,
            service: m.service,
            time,
            value: v,
            kind: m.kind,
            unit: m.unit,
            attributes: { ...(m.attributes ?? {}) },
            resource,
          });
        };
        const slots = this.slots.get(m.service);
        if (m.perPod && slots) {
          for (const slot of slots) emit(this.podInfo(slot, time), this.podResource(slot, time));
        } else {
          emit(undefined, { "service.name": m.service, "deployment.environment.name": this.env });
        }
      }
    }
  }

  /** Drops traces that had not finished when data collection stopped ("now"). */
  private finalizeSpans() {
    const traceEnd = new Map<string, number>();
    for (const s of this.spans)
      traceEnd.set(s.traceId, Math.max(traceEnd.get(s.traceId) ?? 0, s.start + s.duration));
    this.spans = this.spans.filter((s) => traceEnd.get(s.traceId)! <= this.end);
    const kept = new Set(this.spans.map((s) => s.traceId));
    for (let i = this.logs.length - 1; i >= 0; i--) {
      const l = this.logs[i]!;
      if (l.time >= this.end || (l.traceId && !kept.has(l.traceId) && l.time > this.end - 30_000))
        this.logs.splice(i, 1);
    }
  }
}

function isOptional(call: CallDef): boolean {
  return call.type !== "produce" && call.optional === true;
}

function toOpError(e: NonNullable<FaultDef["error"]>): OpError {
  return { message: e.message, type: e.type, httpStatus: e.httpStatus ?? 500 };
}

/** Identity of a metric series definition; attribute order does not matter. */
function metricKey(m: MetricDef): string {
  const attrs = Object.entries(m.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return `${m.service}|${m.name}|${JSON.stringify(attrs)}`;
}

function exceptionEvent(time: number, error: OpError): SpanEvent {
  return {
    time,
    name: "exception",
    attributes: { "exception.type": error.type, "exception.message": error.message },
  };
}
