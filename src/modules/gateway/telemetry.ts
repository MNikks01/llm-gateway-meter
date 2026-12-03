import { metrics as otelMetrics, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import type { Metrics } from "../../lib/metrics.js";
import type { CallStatus } from "../usage/repository.js";

export interface CallRecord {
  tenant: string;
  model: string;
  status: CallStatus;
  streamed: boolean;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
  ttftMs: number | null;
}

const SCOPE = "llm-gateway-meter";

/**
 * One place that reports a finished call: Prometheus counters for the scrape path, and OpenTelemetry GenAI
 * spans and metrics (gen_ai.* semantic conventions) for the OTLP path. Create after initTelemetry.
 */
export function createGatewayTelemetry(metrics: Metrics) {
  const tracer = trace.getTracer(SCOPE);
  const meter = otelMetrics.getMeter(SCOPE);
  const tokenUsage = meter.createHistogram("gen_ai.client.token.usage", { unit: "{token}", description: "Tokens per call" });
  const opDuration = meter.createHistogram("gen_ai.client.operation.duration", { unit: "s", description: "Completion call duration" });
  const ttftHist = meter.createHistogram("gen_ai.server.time_to_first_token", { unit: "s", description: "Time to first streamed chunk" });
  const costCounter = meter.createCounter("llm.gateway.cost", { unit: "USD", description: "Spend from the gateway price table" });

  return {
    startSpan(tenant: string, model: string, streamed: boolean): Span {
      return tracer.startSpan(`chat ${model}`, {
        kind: SpanKind.CLIENT,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": model,
          "llm.gateway.tenant": tenant,
          "llm.gateway.streamed": streamed,
        },
      });
    },

    finish(span: Span, c: CallRecord) {
      const labels = { tenant: c.tenant, model: c.model };
      metrics.requests.inc({ ...labels, status: c.status });
      metrics.tokens.inc({ ...labels, type: "prompt" }, c.promptTokens);
      metrics.tokens.inc({ ...labels, type: "completion" }, c.completionTokens);
      metrics.cost.inc(labels, c.costUsd);
      metrics.duration.observe({ ...labels, streamed: String(c.streamed) }, c.latencyMs / 1000);
      if (c.ttftMs !== null) metrics.ttft.observe(labels, c.ttftMs / 1000);

      const attrs = {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": c.model,
        "llm.gateway.tenant": c.tenant,
        ...(c.status === "ok" ? {} : { "error.type": c.status }),
      };
      tokenUsage.record(c.promptTokens, { ...attrs, "gen_ai.token.type": "input" });
      tokenUsage.record(c.completionTokens, { ...attrs, "gen_ai.token.type": "output" });
      opDuration.record(c.latencyMs / 1000, attrs);
      if (c.ttftMs !== null) ttftHist.record(c.ttftMs / 1000, attrs);
      costCounter.add(c.costUsd, attrs);

      span.setAttributes({
        "gen_ai.usage.input_tokens": c.promptTokens,
        "gen_ai.usage.output_tokens": c.completionTokens,
        "llm.gateway.cost_usd": c.costUsd,
        ...(c.ttftMs !== null ? { "llm.gateway.ttft_ms": c.ttftMs } : {}),
      });
      if (c.status !== "ok") span.setStatus({ code: SpanStatusCode.ERROR, message: c.status });
      span.end();
    },
  };
}

export type GatewayTelemetry = ReturnType<typeof createGatewayTelemetry>;
