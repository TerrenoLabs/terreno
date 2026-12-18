/**
 * Vercel socket.io wiring depends on BACKEND_SERVICE=websockets before `./conf` loads.
 * Sharded runs import `server` in api mode first, so this suite stays isolated.
 */
process.env.BACKEND_SERVICE = "websockets";

import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import type {Server} from "node:http";
import type {AddressInfo} from "node:net";

describe("Vercel entry", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = (await import("../app")).default;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("leaves listening to the host", async () => {
    expect(server.listening).toBe(false);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  it("requires a session to read the OpenAPI spec on the host's server", async () => {
    const res = await fetch(`${baseUrl}/openapi.json`);
    expect(res.status).toBe(401);
  });

  it("mounts socket.io on the same server", async () => {
    const res = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=unknown`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {code: number; message: string};
    expect(body.message).toBe("Transport unknown");
  });
});
