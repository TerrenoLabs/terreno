import {afterEach, beforeEach, describe, expect, it, mock} from "bun:test";

import {installDevConsoleLogger, resetDevConsoleLoggerForTests} from "../app/devConsoleLogger";
import {ApiError} from "./apiError";
import {apiFetch, type FetchLike} from "./apiFetch";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: {"Content-Type": "application/json"},
    status,
  });

const captureHeaders = (calls: Headers[]): FetchLike => {
  return async (_input, init) => {
    calls.push(new Headers(init?.headers));
    return jsonResponse(200, {data: {ok: true}});
  };
};

describe("apiFetch x-request-id", () => {
  it("sends x-request-id as a uuid", async (): Promise<void> => {
    const calls: Headers[] = [];
    await apiFetch({fetchImpl: captureHeaders(calls), url: "http://api.test/todos"});
    expect(calls).toHaveLength(1);
    expect(calls[0]?.get("x-request-id") ?? "").toMatch(UUID);
  });

  it("sends a different id on every request", async (): Promise<void> => {
    const calls: Headers[] = [];
    const fetchImpl = captureHeaders(calls);
    await apiFetch({fetchImpl, url: "http://api.test/todos"});
    await apiFetch({fetchImpl, url: "http://api.test/todos"});
    expect(calls[0]?.get("x-request-id")).not.toBe(calls[1]?.get("x-request-id"));
  });

  it("sends the id on a request that fails before any response", async (): Promise<void> => {
    const calls: Headers[] = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      calls.push(new Headers(init?.headers));
      throw new TypeError("offline");
    };
    await expect(apiFetch({fetchImpl, url: "http://api.test/todos"})).rejects.toBeInstanceOf(
      ApiError
    );
    expect(calls[0]?.get("x-request-id") ?? "").toMatch(UUID);
  });
});

describe("ApiError actionable fields", () => {
  it("exposes code, hint, aboutUrl, and requestId from a server error body", async (): Promise<void> => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse(404, {
        code: "todo-not-found",
        links: {about: "https://docs.test/errors#todo-not-found"},
        meta: {hint: "Check the todo id."},
        requestId: "req-123",
        status: 404,
        title: "Todo not found",
      });
    let caught: unknown;
    try {
      await apiFetch({fetchImpl, url: "http://api.test/todos/1"});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiError = caught as ApiError;
    expect(apiError.status).toBe(404);
    expect(apiError.code).toBe("todo-not-found");
    expect(apiError.hint).toBe("Check the todo id.");
    expect(apiError.aboutUrl).toBe("https://docs.test/errors#todo-not-found");
    expect(apiError.requestId).toBe("req-123");
  });

  it("keeps the network-error code for a request that never got a response", async (): Promise<void> => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError("offline");
    };
    let caught: unknown;
    try {
      await apiFetch({fetchImpl, url: "http://api.test/todos"});
    } catch (error) {
      caught = error;
    }
    expect((caught as ApiError).code).toBe("network-error");
  });
});

describe("browser log reporter request id", () => {
  const prevFetch = globalThis.fetch;
  const prevError = console.error;
  const prevWarn = console.warn;

  beforeEach((): void => {
    process.env.TERRENO_DEV_CONSOLE_LOGGER_TEST = "true";
    resetDevConsoleLoggerForTests();
  });

  afterEach((): void => {
    resetDevConsoleLoggerForTests();
    delete process.env.TERRENO_DEV_CONSOLE_LOGGER_TEST;
    globalThis.fetch = prevFetch;
    console.error = prevError;
    console.warn = prevWarn;
  });

  it("tags the reported line for a failed request with the id the request carried", async (): Promise<void> => {
    const reported = mock((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(null, {status: 204}))
    );
    globalThis.fetch = reported as unknown as typeof fetch;
    console.error = (): void => {};
    console.warn = (): void => {};
    installDevConsoleLogger();

    const sent: Headers[] = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      sent.push(new Headers(init?.headers));
      return jsonResponse(500, {code: "internal-error", title: "Boom"});
    };
    await expect(apiFetch({fetchImpl, url: "http://api.test/todos"})).rejects.toBeInstanceOf(
      ApiError
    );
    const requestId = sent[0]?.get("x-request-id");
    expect(requestId ?? "").toMatch(UUID);

    const deadline = Date.now() + 3000;
    while (reported.mock.calls.length === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    const entries = reported.mock.calls.flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body)) as {entries: Array<{requestId?: string}>};
      return body.entries;
    });
    expect(entries.some((entry) => entry.requestId === requestId)).toBe(true);
  });

  it("puts the error code and hint in the reported line for a failed request", async (): Promise<void> => {
    const reported = mock((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(null, {status: 204}))
    );
    globalThis.fetch = reported as unknown as typeof fetch;
    console.error = (): void => {};
    console.warn = (): void => {};
    installDevConsoleLogger();

    const fetchImpl: FetchLike = async () =>
      jsonResponse(404, {
        code: "todo-not-found",
        hint: "Check the todo id.",
        title: "Todo not found",
      });
    await expect(apiFetch({fetchImpl, url: "http://api.test/todos/1"})).rejects.toBeInstanceOf(
      ApiError
    );

    const deadline = Date.now() + 3000;
    while (reported.mock.calls.length === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    const entries = reported.mock.calls.flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body)) as {entries: Array<Record<string, unknown>>};
      return body.entries;
    });
    const serialized = entries.map((entry) => JSON.stringify(entry)).join("\n");
    expect(serialized).toContain("todo-not-found");
    expect(serialized).toContain("Check the todo id.");
  });
});

describe("apiFetch failure reporting privacy", () => {
  it("reports the route without its query string or the server's error text", async (): Promise<void> => {
    const {setRequestFailureReporter} = await import("./requestFailureReporter");
    const seen: {message: string; url: string}[] = [];
    setRequestFailureReporter((failure) => seen.push({message: failure.message, url: failure.url}));
    const fetchImpl: FetchLike = async () => jsonResponse(400, {title: "No user jane@example.com"});
    await apiFetch({fetchImpl, url: "http://api.test/users?email=jane@example.com"}).catch(
      () => undefined
    );
    setRequestFailureReporter(undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("/users");
    expect(JSON.stringify(seen)).not.toContain("jane@example.com");
  });
});
