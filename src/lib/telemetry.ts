import { metrics, trace } from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

export interface TelemetryOptions {
  /** OTLP/HTTP base URL; without it the OpenTelemetry API stays a no-op. */
  endpoint?: string;
  serviceName: string;
  environment: string;
  release?: string;
  metricIntervalMs: number;
}

/**
 * Registers global OpenTelemetry tracer and meter providers that export over OTLP/HTTP.
 * Call before building the app: meters obtained earlier stay no-ops. Returns a flush-and-stop for shutdown.
 */
export function initTelemetry(o: TelemetryOptions): () => Promise<void> {
  if (!o.endpoint) return () => Promise.resolve();
  const base = o.endpoint.replace(/\/$/, "");
  const resource = resourceFromAttributes({
    "service.name": o.serviceName,
    "deployment.environment.name": o.environment,
    ...(o.release ? { "service.version": o.release } : {}),
  });
  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${base}/v1/traces`, timeoutMillis: 10_000 }) })],
  });
  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics`, timeoutMillis: 10_000 }),
        exportIntervalMillis: o.metricIntervalMs,
      }),
    ],
  });
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  return async () => {
    await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
  };
}
