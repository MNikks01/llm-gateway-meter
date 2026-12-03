import { createServer } from "node:http";

/**
 * A tiny OpenAI-compatible server for local demos, CI and load tests: no GPU needed.
 * Model "fail" answers 500. MOCK_LATENCY_MS delays each response (and each streamed chunk by a tenth of it).
 */
const latency = Number(process.env.MOCK_LATENCY_MS ?? 50);
const port = Number(process.env.PORT ?? 8000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const words = "Namaste! This is a mock completion from the demo upstream.".split(" ");

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") return void res.end("ok");
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
  let raw = "";
  req.on("data", (c: Buffer) => (raw += c.toString()));
  req.on("end", () => {
    void (async () => {
      let body: { model?: string; messages?: unknown[]; stream?: boolean; stream_options?: { include_usage?: boolean } };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return void res.writeHead(400).end(JSON.stringify({ error: { message: "bad json" } }));
      }
      await sleep(latency);
      if (body.model === "fail") return void res.writeHead(500).end(JSON.stringify({ error: { message: "boom" } }));
      const usage = { prompt_tokens: Math.ceil(JSON.stringify(body.messages ?? []).length / 4), completion_tokens: words.length };
      const base = { id: "chatcmpl-mock", created: Math.floor(Date.now() / 1000), model: body.model };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: words.join(" ") }, finish_reason: "stop" }],
            usage,
          }),
        );
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const w of words) {
        res.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `${w} ` } }] })}\n\n`,
        );
        await sleep(latency / 10);
      }
      if (body.stream_options?.include_usage)
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      res.end("data: [DONE]\n\n");
    })();
  });
});
server.listen(port, "0.0.0.0", () => console.log(`mock upstream on :${port}`));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
