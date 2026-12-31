import {
  createTraceState,
  isSpanContextValid,
  isValidSpanId,
  isValidTraceId,
  trace,
  type Context,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
} from '@opentelemetry/api';

export const TRACEPARENT_HEADER = 'traceparent';
export const TRACESTATE_HEADER = 'tracestate';

const TRACEPARENT_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-(.*))?$/i;

export type HeaderCarrier = Record<string, string | string[] | undefined>;

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim().length > 0) {
        return item.trim();
      }
    }
  }
  return undefined;
}

/**
 * Case-insensitive `TextMapGetter` for plain header records.
 */
export const caseInsensitiveRecordGetter: TextMapGetter<HeaderCarrier> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    if (key in carrier) {
      return carrier[key];
    }
    const target = key.toLowerCase();
    for (const existingKey of Object.keys(carrier)) {
      if (existingKey.toLowerCase() === target) {
        return carrier[existingKey];
      }
    }
    return undefined;
  },
};

export const recordSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

/**
 * Zero-dependency W3C Trace Context (`traceparent` / `tracestate`) propagator.
 * Strictly validates version `00` format, rejects version `ff`, and rejects all-zero IDs.
 */
export class W3CTraceContextPropagator implements TextMapPropagator<HeaderCarrier> {
  inject(
    context: Context,
    carrier: HeaderCarrier,
    setter: TextMapSetter<HeaderCarrier>
  ): void {
    const spanContext = trace.getSpanContext(context);
    if (!spanContext || !isSpanContextValid(spanContext)) {
      return;
    }

    const flags = (spanContext.traceFlags & 0xff).toString(16).padStart(2, '0');
    const traceparent = `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
    setter.set(carrier, TRACEPARENT_HEADER, traceparent);

    if (spanContext.traceState) {
      const serialized = spanContext.traceState.serialize();
      if (serialized) {
        setter.set(carrier, TRACESTATE_HEADER, serialized);
      }
    }
  }

  extract(
    context: Context,
    carrier: HeaderCarrier,
    getter: TextMapGetter<HeaderCarrier>
  ): Context {
    const rawTraceparent = firstHeaderValue(
      getter.get(carrier, TRACEPARENT_HEADER)
    );
    if (!rawTraceparent) {
      return context;
    }

    const match = TRACEPARENT_RE.exec(rawTraceparent);
    if (!match) {
      return context;
    }

    const version = match[1].toLowerCase();
    if (version === 'ff') {
      return context;
    }
    if (version === '00' && match[5] !== undefined) {
      return context;
    }

    const traceId = match[2].toLowerCase();
    const spanId = match[3].toLowerCase();
    if (!isValidTraceId(traceId) || !isValidSpanId(spanId)) {
      return context;
    }

    const traceFlags = Number.parseInt(match[4], 16);
    const rawTracestate = getter.get(carrier, TRACESTATE_HEADER);
    const joinedTracestate = Array.isArray(rawTracestate)
      ? rawTracestate.filter(Boolean).join(',')
      : rawTracestate;
    const trimmedTracestate = joinedTracestate?.trim();

    return trace.setSpanContext(context, {
      traceId,
      spanId,
      traceFlags,
      isRemote: true,
      ...(trimmedTracestate
        ? { traceState: createTraceState(trimmedTracestate) }
        : {}),
    });
  }

  fields(): string[] {
    return [TRACEPARENT_HEADER, TRACESTATE_HEADER];
  }
}

/**
 * Normalizes a Web `Headers` object or plain record into a mutable `HeaderCarrier`.
 */
export function normalizeHeadersInput(
  headers?: Headers | HeaderCarrier | null
): HeaderCarrier {
  if (!headers) {
    return {};
  }
  if (headers instanceof Headers) {
    const out: HeaderCarrier = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  return headers;
}
