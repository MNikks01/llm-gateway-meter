import type { Logger } from "pino";
import type { Metrics } from "../../lib/metrics.js";
import { costUsd, type PriceTable } from "../pricing/pricing.js";
import type { CallStatus, UsageRepository } from "../usage/repository.js";
import { ChatRequest, CompletionBody } from "./schemas.js";
import { inspectEvent, SseSplitter } from "./sse.js";
import type { GatewayTelemetry } from "./telemetry.js";

export interface Tenant {
  id: number;
  name: string;
}

export type ChatResult = { type: "json"; status: number; body: unknown } | { type: "stream"; events: AsyncGenerator<string, void> };

export interface GatewayDeps {
  upstreamUrl: string;
  upstreamApiKey?: string;
  timeoutMs: number;
  pricing: PriceTable;
  usage: UsageRepository;
  telemetry: GatewayTelemetry;
  metrics: Metrics;
  log: Logger;
}

const openAiError = (message: string, type: string) => ({ error: { message, type } });

/**
 * Forwards OpenAI-compatible chat completions to the upstream, metering every call per tenant.
 * Completions are not retried: they are not idempotent and each attempt costs tokens.
 */
export class GatewayService {
  constructor(private readonly d: GatewayDeps) {}

  models() {
    return { object: "list", data: Object.keys(this.d.pricing).map((id) => ({ id, object: "model", owned_by: "gateway" })) };
  }

  async chat(tenant: Tenant, raw: unknown, signal: AbortSignal, requestId: string): Promise<ChatResult> {
    const body = ChatRequest.parse(raw);
    if (!this.d.pricing[body.model]) {
      this.d.metrics.requests.inc({ tenant: tenant.name, model: "unknown", status: "client_error" });
      return { type: "json", status: 404, body: openAiError(`Model ${body.model} is not served by this gateway`, "invalid_request_error") };
    }

    const budget = await this.d.usage.budgetState(tenant.id);
    if (budget.monthlyBudgetUsd !== null && budget.spendUsd >= budget.monthlyBudgetUsd) {
      this.d.metrics.budgetRejections.inc({ tenant: tenant.name });
      return {
        type: "json",
        status: 429,
        body: openAiError(`Monthly budget of $${budget.monthlyBudgetUsd.toFixed(2)} is spent`, "budget_exceeded"),
      };
    }

    const streamed = body.stream === true;
    const clientWantsUsage = body.stream_options?.include_usage === true;
    // Ask for usage on streams so tokens can be counted; the extra chunk is stripped unless the client asked for it.
    const upstreamBody = streamed ? { ...body, stream_options: { ...body.stream_options, include_usage: true } } : body;

    const span = this.d.telemetry.startSpan(tenant.name, body.model, streamed);
    const started = performance.now();
    const timeout = AbortSignal.timeout(this.d.timeoutMs);
    const call = { tenant, model: body.model, streamed, started, span };

    let upstream: Response;
    try {
      upstream = await this.d.metrics.track("upstream", () =>
        fetch(`${this.d.upstreamUrl.replace(/\/$/, "")}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
            ...(this.d.upstreamApiKey ? { authorization: `Bearer ${this.d.upstreamApiKey}` } : {}),
          },
          body: JSON.stringify(upstreamBody),
          signal: AbortSignal.any([signal, timeout]),
          redirect: "error",
        }),
      );
    } catch (err) {
      const status = this.abortStatus(signal, timeout) ?? "upstream_error";
      if (status === "upstream_error") this.d.log.warn({ err }, "upstream unreachable");
      await this.finish(call, status, null, null);
      return status === "timeout"
        ? { type: "json", status: 504, body: openAiError("Upstream timed out", "upstream_timeout") }
        : { type: "json", status: 502, body: openAiError("Upstream unavailable", "upstream_error") };
    }

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      const clientError = upstream.status < 500;
      await this.finish(call, clientError ? "client_error" : "upstream_error", null, null);
      if (!clientError) return { type: "json", status: 502, body: openAiError("Upstream error", "upstream_error") };
      // 4xx from the upstream (bad parameters, context too long) is the caller's to see.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = openAiError(text.slice(0, 500) || "Upstream rejected the request", "invalid_request_error");
      }
      return { type: "json", status: upstream.status, body: parsed };
    }

    if (!streamed) {
      let json: unknown;
      try {
        json = await upstream.json();
      } catch {
        await this.finish(call, this.abortStatus(signal, timeout) ?? "upstream_error", null, null);
        return { type: "json", status: 502, body: openAiError("Upstream sent an invalid response", "upstream_error") };
      }
      const usage = CompletionBody.safeParse(json).data?.usage ?? null;
      await this.finish(call, "ok", usage, null);
      return { type: "json", status: 200, body: json };
    }

    return { type: "stream", events: this.relay(call, upstream, clientWantsUsage, signal, timeout) };
  }

  /** Passes stream events through as they arrive, reading usage and time to first token on the way. Never throws. */
  private async *relay(
    call: CallContext,
    upstream: Response,
    clientWantsUsage: boolean,
    signal: AbortSignal,
    timeout: AbortSignal,
  ): AsyncGenerator<string, void> {
    const reader = upstream.body!.pipeThrough(new TextDecoderStream()).getReader();
    const splitter = new SseSplitter();
    let usage: { prompt_tokens: number; completion_tokens: number } | null = null;
    let ttftMs: number | null = null;
    let status: CallStatus = "client_aborted"; // if the consumer stops early, the client went away
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        ttftMs ??= Math.round(performance.now() - call.started);
        for (const event of splitter.push(value)) {
          const seen = inspectEvent(event);
          if (seen.usage) usage = seen.usage;
          if (seen.usageOnly && !clientWantsUsage) continue;
          yield event;
        }
      }
      const rest = splitter.rest();
      if (rest.trim()) yield rest;
      status = "ok";
    } catch (err) {
      status = this.abortStatus(signal, timeout) ?? "upstream_error";
      if (status === "upstream_error") this.d.log.warn({ err }, "upstream stream failed");
    } finally {
      await reader.cancel().catch(() => undefined);
      await this.finish(call, status, usage, ttftMs);
    }
  }

  private abortStatus(signal: AbortSignal, timeout: AbortSignal): CallStatus | null {
    if (signal.aborted) return "client_aborted";
    if (timeout.aborted) return "timeout";
    return null;
  }

  /** Stores the usage event and reports metrics and the span. A storage failure is logged and counted, not thrown. */
  private async finish(
    call: CallContext,
    status: CallStatus,
    usage: { prompt_tokens: number; completion_tokens: number } | null,
    ttftMs: number | null,
  ) {
    const tokens = { promptTokens: usage?.prompt_tokens ?? 0, completionTokens: usage?.completion_tokens ?? 0 };
    const record = {
      tenant: call.tenant.name,
      model: call.model,
      status,
      streamed: call.streamed,
      ...tokens,
      costUsd: costUsd(this.d.pricing, call.model, tokens),
      latencyMs: Math.round(performance.now() - call.started),
      ttftMs,
    };
    this.d.telemetry.finish(call.span, record);
    try {
      await this.d.usage.record({ ...record, tenantId: call.tenant.id });
    } catch (err) {
      this.d.metrics.usageWriteFailures.inc();
      this.d.log.error({ err, tenant: call.tenant.name }, "failed to store usage event");
    }
  }
}

interface CallContext {
  tenant: Tenant;
  model: string;
  streamed: boolean;
  started: number;
  span: ReturnType<GatewayTelemetry["startSpan"]>;
}
