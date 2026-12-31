import { afterEach, describe, expect, it } from 'bun:test';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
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
  type OtelLiteHandle,
} from '../src';

describe('@kido/otel-lite', () => {
  let handle: OtelLiteHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.shutdown();
      handle = null;
    }
  });

  it('initializes in disabled mode when no exporters are configured', () => {
    handle = initOtelLite({ serviceName: 'demo-disabled' });
    expect(handle.isEnabled).toBe(false);
    expect(handle.exporterMode).toBe('disabled');
    expect(getActiveTraceId()).toBeUndefined();
  });

  it('initializes in otlp-http and console modes without throwing', () => {
    handle = initOtelLite({
      serviceName: 'demo-otlp',
      serviceVersion: '1.2.3',
      otlpEndpoint: 'http://127.0.0.1:4318',
      otlpHeaders: { authorization: 'Bearer test' },
      sampleRatio: 0.5,
    });
    expect(handle.isEnabled).toBe(true);
    expect(handle.exporterMode).toBe('otlp-http');
  });

  it('preserves exact W3C traceId continuity across HTTP -> BullMQ _otel -> NATS headers', async () => {
    const exporter = new InMemorySpanExporter();
    handle = initOtelLite({
      serviceName: 'checkout-pipeline',
      serviceVersion: '1.0.0',
      extraSpanProcessors: [new SimpleSpanProcessor(exporter)],
    });

    expect(handle.isEnabled).toBe(true);
    expect(handle.exporterMode).toBe('custom');

    const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const upstreamSpanId = '00f067aa0ba902b7';
    const incomingHeaders = {
      Traceparent: `00-${upstreamTraceId}-${upstreamSpanId}-01`,
      Tracestate: 'vendor=abc',
    };

    let bullJobData: Record<string, unknown> = {};
    let natsHeaders: Record<string, string> = {};
    let outboundHeaders: Record<string, string> = {};
    let httpActiveTraceId: string | undefined;
    let bullActiveTraceId: string | undefined;
    let natsActiveTraceId: string | undefined;

    await withHttpSpan('post', '/api/orders', incomingHeaders, async () => {
      httpActiveTraceId = getActiveTraceId();
      outboundHeaders = injectHttpHeaders({ 'content-type': 'application/json' });
      const rawJob = { orderId: 'ord_42' };
      bullJobData = injectBullMqTrace(rawJob);
      expect(rawJob).not.toHaveProperty(OTEL_JOB_CARRIER_KEY);
      expect(bullJobData).toHaveProperty(OTEL_JOB_CARRIER_KEY);

      await withSpan('db.insert_order', { 'db.system': 'postgresql' }, async () => {
        await Promise.resolve();
        expect(getActiveTraceId()).toBe(upstreamTraceId);
      });
    });

    await withBullMqSpan(
      'orders',
      'dispatch-order',
      109,
      bullJobData,
      async () => {
        bullActiveTraceId = getActiveTraceId();
        natsHeaders = injectNatsTrace({ 'x-origin': 'worker' });
        await Promise.resolve();
      }
    );

    await withNatsSpan('orders.dispatched', natsHeaders, async () => {
      natsActiveTraceId = getActiveTraceId();
      await Promise.resolve();
    });

    expect(httpActiveTraceId).toBe(upstreamTraceId);
    expect(bullActiveTraceId).toBe(upstreamTraceId);
    expect(natsActiveTraceId).toBe(upstreamTraceId);
    expect(outboundHeaders.traceparent).toMatch(
      new RegExp(`^00-${upstreamTraceId}-[0-9a-f]{16}-01$`)
    );
    expect(outboundHeaders.tracestate).toBe('vendor=abc');
    expect(outboundHeaders['content-type']).toBe('application/json');
    expect(natsHeaders['x-origin']).toBe('worker');
    expect(natsHeaders.traceparent).toMatch(
      new RegExp(`^00-${upstreamTraceId}-[0-9a-f]{16}-01$`)
    );

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(4);

    const httpSpan = spans.find((s) => s.name === 'POST /api/orders');
    const dbSpan = spans.find((s) => s.name === 'db.insert_order');
    const bullSpan = spans.find((s) => s.name === 'orders dispatch-order');
    const natsSpan = spans.find((s) => s.name === 'orders.dispatched process');

    expect(httpSpan).toBeDefined();
    expect(dbSpan).toBeDefined();
    expect(bullSpan).toBeDefined();
    expect(natsSpan).toBeDefined();

    // Every single span shares the exact upstream W3C traceId.
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(upstreamTraceId);
      expect(span.resource.attributes['service.name']).toBe('checkout-pipeline');
      expect(span.resource.attributes['service.version']).toBe('1.0.0');
    }

    // Verify parent-child causal linkage across HTTP -> DB, HTTP -> BullMQ -> NATS.
    expect(httpSpan?.parentSpanContext?.spanId).toBe(upstreamSpanId);
    expect(httpSpan?.kind).toBe(SpanKind.SERVER);
    expect(httpSpan?.attributes['http.request.method']).toBe('POST');
    expect(httpSpan?.attributes['http.route']).toBe('/api/orders');

    expect(dbSpan?.parentSpanContext?.spanId).toBe(httpSpan?.spanContext().spanId);

    expect(bullSpan?.kind).toBe(SpanKind.CONSUMER);
    expect(bullSpan?.parentSpanContext?.spanId).toBe(httpSpan?.spanContext().spanId);
    expect(bullSpan?.attributes['messaging.system']).toBe('bullmq');
    expect(bullSpan?.attributes['messaging.destination.name']).toBe('orders');
    expect(bullSpan?.attributes['messaging.message.id']).toBe('109');

    expect(natsSpan?.kind).toBe(SpanKind.CONSUMER);
    expect(natsSpan?.parentSpanContext?.spanId).toBe(bullSpan?.spanContext().spanId);
    expect(natsSpan?.attributes['messaging.system']).toBe('nats');
    expect(natsSpan?.attributes['messaging.destination.name']).toBe(
      'orders.dispatched'
    );
  });

  it('records exceptions and ERROR status on sync and async failures', async () => {
    const exporter = new InMemorySpanExporter();
    handle = initOtelLite({
      serviceName: 'error-check',
      extraSpanProcessors: [new SimpleSpanProcessor(exporter)],
    });

    expect(() =>
      withSpan('sync.fail', { step: 1 }, () => {
        throw new Error('sync boom');
      })
    ).toThrow('sync boom');

    await expect(
      withSpan('async.fail', { step: 2 }, async () => {
        await Promise.resolve();
        throw new Error('async boom');
      })
    ).rejects.toThrow('async boom');

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.status.code).toBe(SpanStatusCode.ERROR);
      expect(span.events.some((ev) => ev.name === 'exception')).toBe(true);
    }
  });

  it('ignores malformed traceparent headers and starts a fresh valid trace', () => {
    const exporter = new InMemorySpanExporter();
    handle = initOtelLite({
      serviceName: 'fresh-trace',
      extraSpanProcessors: [new SimpleSpanProcessor(exporter)],
    });

    withHttpSpan(
      'GET',
      '/health',
      { traceparent: 'ff-00000000000000000000000000000000-0000000000000000-01' },
      () => {
        const traceId = getActiveTraceId();
        expect(traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(traceId).not.toBe('00000000000000000000000000000000');
      }
    );

    expect(exporter.getFinishedSpans()).toHaveLength(1);
  });
});
