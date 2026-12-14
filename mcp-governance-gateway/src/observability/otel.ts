import { SpanStatusCode, trace, type Span, type Tracer } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export interface GatewayTelemetry {
  tracer: Tracer;
  memoryExporter: InMemorySpanExporter;
  getRecordedSpans: () => ReadableSpan[];
  resetSpans: () => void;
  shutdown: () => Promise<void>;
}

export function createGatewayTelemetry(options?: {
  otlpEndpoint?: string;
}): GatewayTelemetry {
  const memoryExporter = new InMemorySpanExporter();
  const processors: SpanProcessor[] = [new SimpleSpanProcessor({ exporter: memoryExporter })];

  const endpoint = options?.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint && endpoint.trim().length > 0) {
    const otlpExporter = new OTLPTraceExporter({
      url: endpoint.endsWith('/v1/traces') ? endpoint : `${endpoint.replace(/\/$/, '')}/v1/traces`,
    });
    processors.push(new BatchSpanProcessor({ exporter: otlpExporter }));
  }

  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: 'servicing-crm-mcp-governance-gateway',
      [ATTR_SERVICE_VERSION]: '0.2.0',
    }),
    spanProcessors: processors,
  });

  const tracer = provider.getTracer('mcp-governance-gateway', '0.2.0');

  return {
    tracer,
    memoryExporter,
    getRecordedSpans: () => memoryExporter.getFinishedSpans(),
    resetSpans: () => memoryExporter.reset(),
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}

export async function withToolSpan<T>(
  tracer: Tracer | undefined,
  spanName: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span | undefined) => Promise<T>,
): Promise<T> {
  const activeTracer = tracer ?? trace.getTracer('mcp-governance-gateway-noop');
  return activeTracer.startActiveSpan(spanName, { attributes }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}
