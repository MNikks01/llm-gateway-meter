import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { applyServerTimeouts, closeServer } from "../../src/lib/lifecycle.js";

describe("closeServer", () => {
  it("lets an in-flight request finish, then closes", async () => {
    const server = createServer((_req, res) => setTimeout(() => res.end("done"), 100));
    applyServerTimeouts(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const inFlight = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 20));
    await closeServer(server);
    expect(await inFlight).toBe("done");
    expect(server.listening).toBe(false);
    expect(server.keepAliveTimeout).toBeGreaterThan(60_000);
  });
});
