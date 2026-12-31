/**
 * @kido/otel-lite
 *
 * Ultra-lightweight OpenTelemetry W3C tracer using only:
 * - `@opentelemetry/api`
 * - `@opentelemetry/sdk-trace-base`
 * - `@opentelemetry/exporter-trace-otlp-http`
 * - `@opentelemetry/resources`
 *
 * Includes built-in `AsyncLocalStorage` context management, W3C Trace Context
 * (`traceparent`/`tracestate`) propagation, and carriers for HTTP, BullMQ (`_otel`),
 * and NATS JetStream headers — with zero auto-instrumentation bloat.
 */

import {
  SpanKind,
  SpanStatusCode,
  context,
  isSpanContextValid,
  propagation,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BasicTracerProvider,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { AsyncLocalStorageContextManager } from './context-manager';
import {
  W3CTraceContextPropagator,
  caseInsensitiveRecordGetter,
  normalizeHeadersInput,
  recordSetter,
  type HeaderCarrier,
} from './w3c-propagator';

export {
  AsyncLocalStorageContextManager,
} from './context-manager';
export {
  TRACEPARENT_HEADER,
  TRACESTATE_HEADER,
  W3CTraceContextPropagator,
  caseInsensitiveRecordGetter,
  type HeaderCarrier,
} from './w3c-propagator';

export const OTEL_JOB_CARRIER_KEY = '_otel' as const;

export type OtelExporterMode =
  | 'otlp-http'
  | 'console'
  | 'otlp-http+console'
  | 'custom'
  | 'disabled';

export interface InitOtelLiteOptions {
  serviceName: string;
  serviceVersion?: string;
  otlpEndpoint?: string;
  otlpHeaders?: Record<string, string>;
  consoleExport?: boolean;
  sampleRatio?: number;
  extraSpanProcessors?: SpanProcessor[];
}

export interface OtelLiteHandle {
  tracer: Tracer;
  provider: BasicTracerProvider;
  shutdown: () => Promise<void>;
  isEnabled: boolean;
  exporterMode: OtelExporterMode;
}

export interface WithSpanOptions {
  kind?: SpanKind;
  context?: Context;
  tracerName?: string;
}

const DEFAULT_TRACER_NAME = 'otel-lite';

let defaultTracerName = DEFAULT_TRACER_NAME;
let activeInitId = 0;

function normalizeOtlpTracesUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim();
  try {
    const parsed = new URL(trimmed);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/v1/traces';
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function createSampler(sampleRatio?: number): Sampler {
  if (sampleRatio === undefined) {
    return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
  if (!Number.isFinite(sampleRatio) || sampleRatio <= 0) {
    return new ParentBasedSampler({ root: new AlwaysOffSampler() });
  }
  if (sampleRatio >= 1) {
    return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
  return new ParentBasedSampler({
    root: new TraceIdRatioBasedSampler(sampleRatio),
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordSpanError(span: Span, error: unknown): void {
  span.recordException(
    error instanceof Error ? error : new Error(toErrorMessage(error))
  );
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: toErrorMessage(error),
  });
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<unknown>).then === 'function'
  );
}

function isPlainCarrierRecord(value: unknown): value is HeaderCarrier {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyStringHeaders(
  headers?: Headers | HeaderCarrier | null
): Record<string, string> {
  const normalized = normalizeHeadersInput(headers);
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === 'string') {
      copy[key] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      copy[key] = value.join(',');
    }
  }
  return copy;
}

/**
 * Initializes the lightweight OpenTelemetry tracing SDK with W3C Trace Context
 * propagation, `AsyncLocalStorage` context management, and explicit span processors.
 */
export function initOtelLite(options: InitOtelLiteOptions): OtelLiteHandle {
  const serviceName = options.serviceName.trim();
  if (!serviceName) {
    throw new Error('initOtelLite requires a non-empty serviceName');
  }

  const endpoint = options.otlpEndpoint?.trim();
  const hasOtlp = Boolean(endpoint);
  const hasConsole = Boolean(options.consoleExport);
  const extraProcessors = options.extraSpanProcessors ?? [];

  const spanProcessors: SpanProcessor[] = [];

  if (hasOtlp && endpoint) {
    const otlpExporter = new OTLPTraceExporter({
      url: normalizeOtlpTracesUrl(endpoint),
      ...(options.otlpHeaders ? { headers: options.otlpHeaders } : {}),
    });
    // Adapt exporter across @opentelemetry/sdk-trace v2/v3 Resource type declarations.
    spanProcessors.push(
      new BatchSpanProcessor(otlpExporter as unknown as SpanExporter)
    );
  }

  if (hasConsole) {
    spanProcessors.push(new SimpleSpanProcessor(new ConsoleSpanExporter()));
  }

  for (const processor of extraProcessors) {
    spanProcessors.push(processor);
  }

  let exporterMode: OtelExporterMode = 'disabled';
  if (hasOtlp && hasConsole) {
    exporterMode = 'otlp-http+console';
  } else if (hasOtlp) {
    exporterMode = 'otlp-http';
  } else if (hasConsole) {
    exporterMode = 'console';
  } else if (extraProcessors.length > 0) {
    exporterMode = 'custom';
  }

  const resource = resourceFromAttributes({
    'service.name': serviceName,
    ...(options.serviceVersion
      ? { 'service.version': options.serviceVersion }
      : {}),
  });

  const provider = new BasicTracerProvider({
    // Adapt @opentelemetry/resources v3 Resource to v2 TracerProviderOptions structurally.
    resource: resource as unknown as NonNullable<
      ConstructorParameters<typeof BasicTracerProvider>[0]
    >['resource'],
    sampler: createSampler(options.sampleRatio),
    spanProcessors,
  });

  const initId = ++activeInitId;
  defaultTracerName = serviceName;

  context.disable();
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

  propagation.disable();
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  trace.disable();
  trace.setGlobalTracerProvider(provider);

  const tracer = provider.getTracer(serviceName, options.serviceVersion);
  const isEnabled = spanProcessors.length > 0;

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = async (): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        await provider.shutdown();
        if (activeInitId === initId) {
          trace.disable();
          propagation.disable();
          context.disable();
          defaultTracerName = DEFAULT_TRACER_NAME;
        }
      })();
    }
    return shutdownPromise;
  };

  return {
    tracer,
    provider,
    shutdown,
    isEnabled,
    exporterMode,
  };
}

/**
 * Returns a tracer scoped to `name`, defaulting to the configured `serviceName`.
 */
export function getTracer(name?: string): Tracer {
  return trace.getTracer(name || defaultTracerName);
}

/**
 * Returns the active valid W3C 32-hex `traceId`, or `undefined` if no valid span is active.
 */
export function getActiveTraceId(): string | undefined {
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return undefined;
  }
  return spanContext.traceId;
}

/**
 * Runs `fn` inside a new active span, automatically recording exceptions,
 * setting span status, and ending the span for both synchronous and async callbacks.
 */
export function withSpan<T>(
  name: string,
  attributes: Attributes | undefined,
  fn: (span: Span) => T,
  options?: WithSpanOptions
): T {
  const tracer = getTracer(options?.tracerName);
  const parentContext = options?.context ?? context.active();
  const spanOptions = {
    kind: options?.kind ?? SpanKind.INTERNAL,
    ...(attributes ? { attributes } : {}),
  };

  return tracer.startActiveSpan(name, spanOptions, parentContext, (span) => {
    try {
      const result = fn(span);
      if (isPromiseLike(result)) {
        return result.then(
          (resolved) => {
            span.setStatus({ code: SpanStatusCode.OK });
            span.end();
            return resolved;
          },
          (error: unknown) => {
            recordSpanError(span, error);
            span.end();
            throw error;
          }
        ) as T;
      }
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
      return result;
    } catch (error) {
      recordSpanError(span, error);
      span.end();
      throw error;
    }
  });
}

/**
 * Extracts a W3C Trace Context from incoming HTTP `Headers` or header record.
 */
export function extractHttpContext(
  headers?: Headers | HeaderCarrier | null
): Context {
  const carrier = normalizeHeadersInput(headers);
  return propagation.extract(context.active(), carrier, caseInsensitiveRecordGetter);
}

/**
 * Injects the active W3C `traceparent`/`tracestate` headers into a shallow copy
 * of `headers` without mutating the caller's object.
 */
export function injectHttpHeaders(
  headers?: Headers | HeaderCarrier | null
): Record<string, string> {
  const carrier = copyStringHeaders(headers);
  propagation.inject(context.active(), carrier, recordSetter);
  return carrier;
}

/**
 * Executes an HTTP request handler inside a `SERVER` span linked to incoming W3C headers.
 */
export function withHttpSpan<T>(
  method: string,
  route: string,
  headers: Headers | HeaderCarrier | undefined | null,
  fn: (span: Span) => T
): T {
  const normalizedMethod = method.toUpperCase();
  const parentContext = extractHttpContext(headers);
  return withSpan(
    `${normalizedMethod} ${route}`,
    {
      'http.request.method': normalizedMethod,
      'http.route': route,
    },
    fn,
    {
      kind: SpanKind.SERVER,
      context: parentContext,
    }
  );
}

/**
 * Returns a shallow clone of `jobData` with the active W3C trace context stored
 * under `OTEL_JOB_CARRIER_KEY` (`_otel`). Does not mutate the input object.
 */
export function injectBullMqTrace<T extends Record<string, unknown>>(
  jobData: T
): T & { [OTEL_JOB_CARRIER_KEY]?: Record<string, string> } {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier, recordSetter);
  if (Object.keys(carrier).length === 0) {
    return { ...jobData };
  }
  return {
    ...jobData,
    [OTEL_JOB_CARRIER_KEY]: carrier,
  };
}

/**
 * Extracts a W3C Trace Context from `jobData._otel` when present.
 */
export function extractBullMqContext(
  jobData?: Record<string, unknown> | null
): Context {
  const rawCarrier = jobData?.[OTEL_JOB_CARRIER_KEY];
  if (!isPlainCarrierRecord(rawCarrier)) {
    return context.active();
  }
  return propagation.extract(context.active(), rawCarrier, caseInsensitiveRecordGetter);
}

/**
 * Executes a BullMQ job processor inside a `CONSUMER` span continued from `jobData._otel`.
 */
export function withBullMqSpan<T>(
  queueName: string,
  jobName: string,
  jobId: string | number | undefined | null,
  jobData: Record<string, unknown> | undefined | null,
  fn: (span: Span) => T
): T {
  const parentContext = extractBullMqContext(jobData);
  return withSpan(
    `${queueName} ${jobName}`,
    {
      'messaging.system': 'bullmq',
      'messaging.destination.name': queueName,
      'messaging.message.id': String(jobId ?? ''),
      'messaging.operation.name': 'process',
      'messaging.bullmq.job.name': jobName,
    },
    fn,
    {
      kind: SpanKind.CONSUMER,
      context: parentContext,
    }
  );
}

/**
 * Injects the active W3C `traceparent`/`tracestate` entries into a shallow copy
 * of NATS JetStream header records.
 */
export function injectNatsTrace(
  headersRecord?: HeaderCarrier | null
): Record<string, string> {
  const carrier = copyStringHeaders(headersRecord);
  propagation.inject(context.active(), carrier, recordSetter);
  return carrier;
}

/**
 * Extracts a W3C Trace Context from a NATS JetStream header record.
 */
export function extractNatsContext(
  headersRecord?: HeaderCarrier | null
): Context {
  if (!headersRecord) {
    return context.active();
  }
  return propagation.extract(
    context.active(),
    headersRecord,
    caseInsensitiveRecordGetter
  );
}

/**
 * Executes a NATS JetStream message handler inside a `CONSUMER` span continued from headers.
 */
export function withNatsSpan<T>(
  subject: string,
  headersRecord: HeaderCarrier | undefined | null,
  fn: (span: Span) => T
): T {
  const parentContext = extractNatsContext(headersRecord);
  return withSpan(
    `${subject} process`,
    {
      'messaging.system': 'nats',
      'messaging.destination.name': subject,
      'messaging.operation.name': 'process',
    },
    fn,
    {
      kind: SpanKind.CONSUMER,
      context: parentContext,
    }
  );
}
