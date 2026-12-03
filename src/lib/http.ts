import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler } from "express";
import cors from "cors";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { Histogram } from "prom-client";
import { z } from "zod";
import { captureError } from "./errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Set by bearerAuth on tenant routes. */
      tenant?: { id: number; name: string };
    }
  }
}

export interface BaseAppOptions {
  logLevel: string;
  trustProxy: boolean;
  /** Browser origins allowed to call the API; empty means no cross-origin access. */
  corsOrigins: string[];
  httpDuration: Histogram<"method" | "route" | "status_code">;
  redact?: string[];
}

/** Express app with request ids, structured logs, security headers and per-route latency metrics. */
export function createBaseApp(o: BaseAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", o.trustProxy);
  app.use(
    pinoHttp({
      level: o.logLevel,
      redact: ["req.headers.authorization", "req.headers.cookie", ...(o.redact ?? [])],
      genReqId: (req, res) => {
        const given = req.headers["x-request-id"];
        const id = typeof given === "string" && /^[\w-]{1,64}$/.test(given) ? given : randomUUID();
        res.setHeader("x-request-id", id);
        return id;
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: o.corsOrigins.length ? o.corsOrigins : false,
      methods: ["GET", "POST", "PATCH", "DELETE"],
      allowedHeaders: ["authorization", "content-type", "x-request-id"],
      maxAge: 600,
    }),
  );
  app.use((req, res, next) => {
    const end = o.httpDuration.startTimer();
    res.on("finish", () => {
      const route = (req.route as { path?: string } | undefined)?.path;
      end({ method: req.method, route: route ? `${req.baseUrl}${route}` : "unmatched", status_code: res.statusCode });
    });
    next();
  });
  return app;
}

/** Rate-limit key for the client IP; IPv6 is grouped by /56 so one host cannot rotate addresses. */
export const ipKey = (req: Request) => ipKeyGenerator(req.ip ?? "");

/** Fixed one-minute window; keyed by client IP unless a key function is given. */
export const perMinute = (limit: number, keyGenerator?: (req: Request) => string) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: keyGenerator ?? ipKey,
    handler: (_req, res) => void res.status(429).json({ error: "Too many requests" }),
  });

const bearer = (req: Request) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];

/** Resolves `Authorization: Bearer <key>` to a tenant in res.locals.tenant, or answers 401 in the OpenAI error shape. */
export function bearerAuth(findTenant: (rawKey: string) => Promise<{ id: number; name: string } | undefined>): RequestHandler {
  return async (req, res, next) => {
    const raw = bearer(req);
    const tenant = raw ? await findTenant(raw) : undefined;
    if (!tenant) return void res.status(401).json({ error: "Missing or invalid API key" });
    res.locals.tenant = tenant;
    next();
  };
}

/** Admin routes: a single operator token, compared in constant time. */
export function adminAuth(token: string): RequestHandler {
  const expected = createHash("sha256").update(token).digest();
  return (req, res, next) => {
    const given = createHash("sha256")
      .update(bearer(req) ?? "")
      .digest();
    if (!timingSafeEqual(given, expected)) return void res.status(401).json({ error: "Missing or invalid admin token" });
    next();
  };
}

interface HttpError {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
  message?: string;
}

const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  if (err instanceof z.ZodError) return void res.status(400).json({ error: "Invalid request", issues: z.flattenError(err) });
  const e: HttpError = typeof err === "object" && err !== null ? err : {};
  const status = e.status ?? e.statusCode ?? 500;
  if (status >= 500) {
    req.log.error({ err }, "request failed");
    captureError(err);
  }
  const message =
    status >= 500
      ? "Internal Server Error"
      : e.type === "entity.parse.failed"
        ? "Invalid JSON body"
        : e.expose
          ? (e.message ?? "Bad request")
          : "Bad request";
  res.status(status).json({ error: message });
};

/** 404 for unmatched routes, then one error handler: validation errors are 400, 5xx details are hidden. */
export function finish(app: Express): Express {
  app.use((_req, res) => void res.status(404).json({ error: "Not found" }));
  app.use(errorHandler);
  return app;
}
