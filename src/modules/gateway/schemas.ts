import { z } from "zod";
import { UpstreamUsage } from "./sse.js";

/** The fields the gateway reads; everything else passes through to the upstream untouched. */
export const ChatRequest = z.looseObject({
  model: z.string().min(1).max(128),
  messages: z.array(z.unknown()).min(1).max(2000),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().optional() }).nullish(),
});
export type ChatRequest = z.infer<typeof ChatRequest>;

export const CompletionBody = z.looseObject({ usage: UpstreamUsage.nullish() });
