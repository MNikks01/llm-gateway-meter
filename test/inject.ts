import type { Express } from "express";
import request from "supertest";

type Options =
  string | { method?: "GET" | "POST" | "PATCH" | "DELETE"; url: string; headers?: Record<string, string>; payload?: string | object };

/** Minimal request helper for integration tests: no port, no server lifecycle. */
export async function inject(app: Express, options: Options) {
  const o = typeof options === "string" ? { url: options } : options;
  const method = (o.method ?? "GET").toLowerCase() as "get" | "post" | "patch" | "delete";
  let req = request(app)[method](o.url);
  for (const [k, v] of Object.entries(o.headers ?? {})) req = req.set(k, v);
  const res = await (o.payload === undefined ? req : req.send(o.payload));
  return { statusCode: res.status, body: res.text, headers: res.headers as Record<string, string>, json: () => JSON.parse(res.text) };
}
