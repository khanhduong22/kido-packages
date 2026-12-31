# @kido/otel-lite

> **Ultra-Lightweight OpenTelemetry W3C Tracer**  
> Only 4 core packages (`@opentelemetry/api`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/resources`) — zero `@opentelemetry/auto-instrumentations-node` monkey-patching bloat. Built-in `AsyncLocalStorage` context manager, W3C Trace Context (`traceparent`/`tracestate`) propagator, and cross-boundary carriers for **HTTP -> BullMQ (`_otel`) -> NATS JetStream**.

---

## 🏛️ 3-Tier Progressive Scale Architecture (`Naive Baseline` → `Tier-0 SME Zero-Infra` → `Tier-1 Growth` → `Tier-2 Big-Tech`)

| Tier | Architecture & Export Pipeline | Dependencies & Footprint | Latency & Context Continuity | When to Use |
| :--- | :--- | :--- | :--- | :--- |
| **Naive Baseline** | **Unstructured `console.log` + Ad-hoc Request IDs**: Logs break at queue/broker hops; no parent-child span DAG or timing histograms. | 0 deps | Zero distributed trace continuity across HTTP, BullMQ, and NATS. | 🛑 **Local debugging only**: Impossible to correlate async worker failures with the originating API call. |
| **Tier-0 SME Zero-Infra** | **`@kido/otel-lite` (`disabled` or `consoleExport: true`)**: Registers W3C context propagation and `AsyncLocalStorage` with zero collector infra required. | 4 core OTel deps (~no monkey-patching) | **< 0.05ms** span overhead; full `traceId` continuity in app logs. | ✅ **Single VPS & early staging**: Emit correlated `traceId` in structured logs before deploying a trace backend. |
| **Tier-1 Growth** | **`@kido/otel-lite` + OTLP/HTTP Collector** (`otlpEndpoint` -> Grafana Tempo / Jaeger / SigNoz / Honeycomb) with `BatchSpanProcessor` + `ParentBasedSampler`. | Same 4 core OTel deps | Non-blocking batched async export; exact W3C `traceId` across HTTP -> BullMQ -> NATS. | ⭐ **Production SaaS & multi-worker APIs**: Full waterfall traces without 50–150MB auto-instrumentation startup tax. |
| **Tier-2 Big-Tech** | **`@kido/otel-lite` + Tail-Based Sampling Collector + `extraSpanProcessors` + Custom `sampleRatio`**: Head-sample noisy health routes down while preserving 100% of errors and slow traces at the gateway collector. | Same 4 core OTel deps + OTel Collector fleet | High-throughput bounded memory buffers; multi-hop microservices DAG across regions. | 🚀 **High-QPS distributed systems**: Predictable CPU/RAM profile with strict semantic conventions and zero runtime patching surprises. |

---

## 📐 Evolutionary Scale Architecture (Mermaid Diagram)

```mermaid
flowchart LR
    subgraph Naive["Naive Baseline"]
        N_HTTP["HTTP Log (reqId=123)"] -.->|"Context Lost"| N_Queue["BullMQ Worker Log"]
        N_Queue -.->|"Context Lost"| N_Nats["NATS Consumer Log"]
    end

    subgraph Lite["@kido/otel-lite (Tier-0 / Tier-1 / Tier-2)"]
        HTTP["withHttpSpan\n(Extract W3C traceparent)"] -->|"injectBullMqTrace (_otel)"| Queue["withBullMqSpan\n(messaging.system=bullmq)"]
        Queue -->|"injectNatsTrace (headers)"| Nats["withNatsSpan\n(messaging.system=nats)"]
        HTTP --> Proc["BatchSpanProcessor\n(OTLP/HTTP) / SimpleSpanProcessor"]
        Queue --> Proc
        Nats --> Proc
        Proc --> Backend["Collector (Tempo / Jaeger / SigNoz)"]
    end
```

---

## 🚀 Usage

```typescript
import {
  OTEL_JOB_CARRIER_KEY,
  getActiveTraceId,
  initOtelLite,
  injectBullMqTrace,
  injectHttpHeaders,
  injectNatsTrace,
  withBullMqSpan,
  withHttpSpan,
  withNatsSpan,
  withSpan,
} from '@kido/otel-lite';

const otel = initOtelLite({
  serviceName: 'orders-api',
  serviceVersion: '1.0.0',
  otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  sampleRatio: 1,
});

// 1. Inbound HTTP handler -> DB child span -> outbound HTTP & BullMQ enqueue
await withHttpSpan('POST', '/api/orders', req.headers, async () => {
  const traceId = getActiveTraceId();
  const outboundHeaders = injectHttpHeaders({ 'content-type': 'application/json' });

  await withSpan('db.create_order', { 'db.system': 'postgresql' }, async () => {
    // Same traceId automatically preserved via AsyncLocalStorage
  });

  const payload = injectBullMqTrace({ orderId: 'ord_1', traceId });
  // payload[OTEL_JOB_CARRIER_KEY] contains { traceparent, tracestate? }
  await queue.add('dispatch', payload);
  return { outboundHeaders };
});

// 2. BullMQ worker -> NATS JetStream publish
await withBullMqSpan('orders', 'dispatch', job.id, job.data, async () => {
  const natsHeaders = injectNatsTrace();
  await js.publish('orders.dispatched', data, { headers: natsHeaders });
});

// 3. NATS JetStream consumer
await withNatsSpan('orders.dispatched', msgHeaders, async () => {
  // Exact same W3C traceId from step 1
});

await otel.shutdown();
```
