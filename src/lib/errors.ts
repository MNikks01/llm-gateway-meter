import * as Sentry from "@sentry/node";

let enabled = false;

/** Error tracking is on only when a DSN is configured; otherwise every call is a no-op. */
export function initErrorTracking(opts: { dsn?: string; environment: string; release?: string }) {
  if (!opts.dsn) return;
  Sentry.init({ dsn: opts.dsn, environment: opts.environment, release: opts.release, tracesSampleRate: 0 });
  enabled = true;
}

export function captureError(err: unknown) {
  if (enabled) Sentry.captureException(err);
}

export async function flushErrors() {
  if (enabled) await Sentry.flush(2_000);
}
