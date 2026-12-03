import { Router, type RequestHandler, type Response } from "express";
import type { GatewayService } from "./service.js";

/** Waits until the socket can take more data, or the client is gone. */
const drained = (res: Response) =>
  new Promise<void>((resolve) => {
    res.once("drain", resolve);
    res.once("close", resolve);
  });

/** OpenAI-compatible endpoints. Clients point their base URL at the gateway and use a tenant key. */
export function gatewayRoutes(deps: { gateway: GatewayService; authenticate: RequestHandler; tenantLimit: RequestHandler }): Router {
  const router = Router();

  router.get("/v1/models", deps.authenticate, (_req, res) => void res.json(deps.gateway.models()));

  router.post("/v1/chat/completions", deps.authenticate, deps.tenantLimit, async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const result = await deps.gateway.chat(res.locals.tenant!, req.body, abort.signal, typeof req.id === "string" ? req.id : "");
    if (result.type === "json") return void res.status(result.status).json(result.body);

    res.status(200).set({ "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    res.flushHeaders();
    for await (const event of result.events) {
      if (res.destroyed) break;
      if (!res.write(event)) await drained(res);
    }
    res.end();
  });
  return router;
}
