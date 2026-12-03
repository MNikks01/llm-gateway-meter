import { z } from "zod";

export const UpstreamUsage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
});

const Chunk = z.looseObject({ choices: z.array(z.unknown()).optional(), usage: UpstreamUsage.nullish() });

/** Splits a text stream into complete server-sent events (each ending in a blank line). */
export class SseSplitter {
  private buffer = "";

  push(text: string): string[] {
    this.buffer += text.replace(/\r\n/g, "\n");
    const events: string[] = [];
    let i: number;
    while ((i = this.buffer.indexOf("\n\n")) !== -1) {
      events.push(this.buffer.slice(0, i + 2));
      this.buffer = this.buffer.slice(i + 2);
    }
    return events;
  }

  /** Whatever is left when the upstream closes without a final blank line. */
  rest(): string {
    const r = this.buffer;
    this.buffer = "";
    return r;
  }
}

/**
 * Reads token usage from one OpenAI-style stream event. `usageOnly` marks the final chunk that carries usage
 * and no choices, which the gateway asked for and strips again unless the client asked too.
 */
export function inspectEvent(event: string): { usage?: z.infer<typeof UpstreamUsage>; usageOnly: boolean } {
  const data = event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  if (!data || data === "[DONE]") return { usageOnly: false };
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return { usageOnly: false };
  }
  const chunk = Chunk.safeParse(json);
  if (!chunk.success || !chunk.data.usage) return { usageOnly: false };
  return { usage: chunk.data.usage, usageOnly: (chunk.data.choices ?? []).length === 0 };
}
