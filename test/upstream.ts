import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Programmable OpenAI-compatible upstream for tests. Model names pick the behaviour. */
export async function startUpstream() {
  const calls: { model: string; body: Record<string, unknown>; requestId?: string; auth?: string }[] = [];
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown> & {
        model: string;
        stream?: boolean;
        stream_options?: { include_usage?: boolean };
      };
      calls.push({ model: body.model, body, requestId: req.headers["x-request-id"] as string, auth: req.headers.authorization });
      if (body.model === "fail") return void res.writeHead(500).end('{"error":"boom"}');
      if (body.model === "reject")
        return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"context too long"}}');
      const delay = body.model === "slow" ? 1500 : 0;
      setTimeout(() => {
        if (!body.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [{ message: { content: "hello" } }], usage }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        let i = 0;
        // "endless" streams until the client goes away, to test aborts.
        const tick = setInterval(() => {
          if (res.destroyed) return clearInterval(tick);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `t${i}` } }] })}\n\n`);
          if (body.model !== "endless" && ++i === 3) {
            clearInterval(tick);
            if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
            res.end("data: [DONE]\n\n");
          }
        }, 5);
      }, delay);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
