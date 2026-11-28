import {afterEach, beforeEach, describe, expect, it, type Mock} from "bun:test";
import {join} from "node:path";
import * as Sentry from "@sentry/bun";

import {initErrorTracking, redactSensitiveEvent} from "./errorTracking";

interface ProbeResult {
  collectsCookies?: boolean;
  collectsUserInfo?: boolean;
  environment?: string;
  initialized: boolean;
  isInitialized: boolean;
  release?: string;
  tracesSampleRate?: number;
}

interface EnvelopePayload {
  environment?: string;
  extra?: Record<string, unknown>;
  items?: {body: string}[];
  message?: string;
  release?: string;
  request?: {
    data?: Record<string, unknown>;
    headers?: Record<string, string>;
    query_string?: string;
    url?: string;
  };
}

interface EnvelopeItem {
  header: Record<string, unknown>;
  payload: EnvelopePayload;
}

const PROBE_PATH = join(__dirname, "tests/fixtures/errorTrackingProbe.ts");

/** A local Sentry-protocol receiver: GlitchTip speaks the same envelope API. */
const startReceiver = (): {
  bodies: string[];
  dsn: string;
  stop: () => void;
} => {
  const bodies: string[] = [];
  const server = Bun.serve({
    fetch: async (req) => {
      bodies.push(await req.text());
      return new Response(JSON.stringify({id: "ok"}), {status: 200});
    },
    port: 0,
  });
  return {
    bodies,
    dsn: `http://publickey@127.0.0.1:${server.port}/1`,
    stop: () => {
      server.stop(true);
    },
  };
};

const parseEnvelope = (body: string): EnvelopeItem[] => {
  const lines = body.split("\n").filter((line) => line.length > 0);
  const items: EnvelopeItem[] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    items.push({header: JSON.parse(lines[i]), payload: JSON.parse(lines[i + 1])});
  }
  return items;
};

const runProbe = async ({
  env = {},
  mode = "options",
  options = {},
}: {
  env?: Record<string, string>;
  mode?: "options" | "capture" | "log";
  options?: Record<string, unknown>;
}): Promise<ProbeResult> => {
  // A clean env: the test process carries SENTRY_*, NODE_ENV and USE_SENTRY_LOGGING from the preload.
  const proc = Bun.spawn([process.execPath, PROBE_PATH], {
    env: {
      HOME: process.env.HOME ?? "",
      PATH: process.env.PATH ?? "",
      PROBE_MODE: mode,
      PROBE_OPTIONS: JSON.stringify(options),
      ...env,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(exitCode, stderr).toBe(0);
  return JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
};

describe("redactSensitiveEvent", () => {
  it("filters credentials in breadcrumbs, contexts, user and arrays, and keeps the rest", () => {
    const event = {
      breadcrumbs: [
        {data: {accessToken: "bc-1", from: "/a", to: "/reset?token=bc-2&ok=1"}, message: "nav"},
      ],
      contexts: {auth: {clientSecret: "ctx-1"}, runtime: {name: "bun"}},
      list: [{name: "kept", password: "arr-1"}, "x"],
      tags: {release: "r1"},
      user: {id: "u1", jwt: "user-1"},
    };
    const redacted = redactSensitiveEvent(event);
    expect(redacted).toEqual({
      breadcrumbs: [
        {
          data: {accessToken: "[Filtered]", from: "/a", to: "/reset?token=[Filtered]&ok=1"},
          message: "nav",
        },
      ],
      contexts: {auth: {clientSecret: "[Filtered]"}, runtime: {name: "bun"}},
      list: [{name: "kept", password: "[Filtered]"}, "x"],
      tags: {release: "r1"},
      user: {id: "u1", jwt: "[Filtered]"},
    });
    expect(event.user.jwt).toBe("user-1");
  });

  it("filters a parameter in any string and leaves look-alike path text alone", () => {
    const redacted = redactSensitiveEvent({
      message: "GET /reset?page=2&resetToken=abc#access_token=def",
      transaction: "/api/token/refresh?page=2&q=1",
    });
    expect(redacted.message).toBe(
      "GET /reset?page=2&resetToken=[Filtered]#access_token=[Filtered]"
    );
    expect(redacted.transaction).toBe("/api/token/refresh?page=2&q=1");
  });

  it("filters the first query parameter of a bare query string", () => {
    expect(redactSensitiveEvent({query_string: "token=abc&page=2"}).query_string).toBe(
      "token=[Filtered]&page=2"
    );
  });

  it("redacts every credential parameter, including one inside another parameter's value", () => {
    expect(redactSensitiveEvent({message: "a=b?token=1&x=2;apiKey=3"}).message).toBe(
      "a=b?token=[Filtered]&x=2;apiKey=[Filtered]"
    );
  });

  it("redacts a credential parameter that ends the string and an empty value", () => {
    expect(redactSensitiveEvent({message: "/x?secret=abc"}).message).toBe("/x?secret=[Filtered]");
    expect(redactSensitiveEvent({message: "/x?password=&q=1"}).message).toBe(
      "/x?password=[Filtered]&q=1"
    );
  });

  it("handles hostile strings in linear time", () => {
    const hostile = [
      "#jwt".repeat(50000),
      `#${"jwt".repeat(50000)}`,
      "&token=".repeat(50000),
      `?${"a".repeat(200000)}`,
    ];
    for (const message of hostile) {
      const started = performance.now();
      redactSensitiveEvent({message});
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  it("never lets the OAuth handoff token or nonce through, in URLs, breadcrumbs or fields", () => {
    const redacted = JSON.stringify(
      redactSensitiveEvent({
        breadcrumbs: [
          {category: "navigation", data: {from: "/login?handoff=abc", to: "/login#ott=abc"}},
        ],
        request: {url: "https://app.example/login?handoff=abc&ok=1#ott=abc"},
        tags: {handoff: "abc", ott: "abc"},
        transaction: "/login?ott=abc",
      })
    );
    expect(redacted).not.toContain("abc");
    expect(redacted).toContain("ok=1");
  });

  it("matches the handoff names whole, so look-alike names are kept", () => {
    expect(
      redactSensitiveEvent({message: "/x?bottom=1&ottoman=2&handoffs=3", tags: {bottom: "kept"}})
    ).toEqual({message: "/x?bottom=1&ottoman=2&handoffs=3", tags: {bottom: "kept"}});
  });

  it("drops anything nested deeper than the cap instead of sending it unchecked", () => {
    let nested: Record<string, unknown> = {leaf: "kept-text"};
    for (let i = 0; i < 20; i++) {
      nested = {child: nested};
    }
    const raw = JSON.stringify(redactSensitiveEvent(nested));
    expect(raw).not.toContain("kept-text");
    expect(raw).toContain("[Filtered]");
  });

  it("keeps numbers, booleans, null and class instances as they are", () => {
    class Opaque {
      password = "inside-an-instance";
    }
    const instance = new Opaque();
    const redacted = redactSensitiveEvent({count: 3, flag: true, instance, none: null});
    expect(redacted).toEqual({count: 3, flag: true, instance, none: null});
    expect(redacted.instance).toBe(instance);
  });

  it("leaves package versions under modules alone", () => {
    const redacted = redactSensitiveEvent({modules: {jsonwebtoken: "9.0.2"}});
    expect(redacted.modules.jsonwebtoken).toBe("9.0.2");
  });
});

describe("initErrorTracking in process", () => {
  // The package preload replaces @sentry/bun, so this only covers the helper's own branching;
  // the child-process tests below run the real SDK.
  it("returns false without a DSN and true with one", () => {
    const saved = process.env.SENTRY_DSN;
    try {
      process.env.SENTRY_DSN = "";
      expect(initErrorTracking()).toBe(false);
      expect(initErrorTracking({dsn: "   "})).toBe(false);
      expect(
        initErrorTracking({dsn: "http://k@127.0.0.1:1/1", environment: "e", release: "r"})
      ).toBe(true);
    } finally {
      process.env.SENTRY_DSN = saved as string;
    }
  });

  it("redacts errors, transactions, spans and logs through the installed hooks", () => {
    const init = Sentry.init as unknown as Mock<(options: Record<string, unknown>) => void>;
    init.mockClear();
    initErrorTracking({dsn: "http://k@127.0.0.1:1/1"});
    const options = init.mock.calls[0]?.[0] as Record<string, (item: object) => unknown>;
    for (const hook of ["beforeSend", "beforeSendLog", "beforeSendSpan", "beforeSendTransaction"]) {
      expect(options[hook]({note: "kept", password: "hunter2"})).toEqual({
        note: "kept",
        password: "[Filtered]",
      });
    }
  });
});

describe("initErrorTracking", () => {
  let receiver: ReturnType<typeof startReceiver>;

  beforeEach(() => {
    receiver = startReceiver();
  });

  afterEach(() => {
    receiver.stop();
  });

  describe("without a DSN", () => {
    it("does nothing and does not throw", async () => {
      const result = await runProbe({});
      expect(result.initialized).toBe(false);
      expect(result.isInitialized).toBe(false);
    });

    it("treats a blank DSN as no DSN", async () => {
      const result = await runProbe({env: {SENTRY_DSN: "  "}});
      expect(result.initialized).toBe(false);
      expect(result.isInitialized).toBe(false);
    });
  });

  describe("with a DSN", () => {
    it("initializes the SDK from SENTRY_DSN with privacy defaults (no user info or cookies, no tracing)", async () => {
      const result = await runProbe({env: {SENTRY_DSN: receiver.dsn}});
      expect(result.initialized).toBe(true);
      expect(result.isInitialized).toBe(true);
      expect(result.collectsUserInfo).toBe(false);
      expect(result.collectsCookies).toBe(false);
      expect(result.tracesSampleRate).toBe(0);
    });

    it("lets sentryOptions change a default but not the redaction", async () => {
      const result = await runProbe({
        mode: "capture",
        options: {dsn: receiver.dsn, sentryOptions: {tracesSampleRate: 0.5}},
      });
      expect(result.tracesSampleRate).toBe(0.5);
      expect(receiver.bodies.length).toBeGreaterThan(0);
      expect(receiver.bodies.join("\n")).not.toContain("header-auth-value");
    });

    it("accepts the DSN as an option", async () => {
      const result = await runProbe({options: {dsn: receiver.dsn}});
      expect(result.initialized).toBe(true);
    });

    it("takes the environment from ERROR_TRACKING_ENVIRONMENT, then NODE_ENV", async () => {
      const explicit = await runProbe({
        env: {
          ERROR_TRACKING_ENVIRONMENT: "staging",
          NODE_ENV: "production",
          SENTRY_DSN: receiver.dsn,
        },
      });
      expect(explicit.environment).toBe("staging");

      const fallback = await runProbe({env: {NODE_ENV: "production", SENTRY_DSN: receiver.dsn}});
      expect(fallback.environment).toBe("production");
    });

    it("honors the SDK's native SENTRY_ENVIRONMENT over the helper's own names", async () => {
      const result = await runProbe({
        env: {
          ERROR_TRACKING_ENVIRONMENT: "staging",
          NODE_ENV: "production",
          SENTRY_DSN: receiver.dsn,
          SENTRY_ENVIRONMENT: "canary",
        },
      });
      expect(result.environment).toBe("canary");
    });

    it("lets an explicit option beat every env var", async () => {
      const result = await runProbe({
        env: {SENTRY_DSN: receiver.dsn, SENTRY_ENVIRONMENT: "canary", SENTRY_RELEASE: "env-1"},
        options: {environment: "from-option", release: "option-1"},
      });
      expect(result.environment).toBe("from-option");
      expect(result.release).toBe("option-1");
    });

    it("takes the release from RELEASE, and honors native SENTRY_RELEASE first", async () => {
      const fromRelease = await runProbe({
        env: {RELEASE: "20261128010203-abcd1234", SENTRY_DSN: receiver.dsn},
      });
      expect(fromRelease.release).toBe("20261128010203-abcd1234");

      const native = await runProbe({
        env: {RELEASE: "ignored", SENTRY_DSN: receiver.dsn, SENTRY_RELEASE: "native-7"},
      });
      expect(native.release).toBe("native-7");
    });

    it("delivers an event envelope to the receiver with environment and release", async () => {
      await runProbe({
        env: {
          ERROR_TRACKING_ENVIRONMENT: "staging",
          RELEASE: "build-42",
          SENTRY_DSN: receiver.dsn,
        },
        mode: "capture",
      });
      const events = receiver.bodies
        .flatMap(parseEnvelope)
        .filter((item) => item.header.type === "event");
      expect(events).toHaveLength(1);
      expect(events[0].payload.message).toBe("probe event");
      expect(events[0].payload.environment).toBe("staging");
      expect(events[0].payload.release).toBe("build-42");
    });

    it("redacts credentials from headers, cookies, bodies, extras and URLs before sending", async () => {
      await runProbe({env: {SENTRY_DSN: receiver.dsn}, mode: "capture"});
      const raw = receiver.bodies.join("\n");
      expect(receiver.bodies.length).toBeGreaterThan(0);
      for (const secret of [
        "header-auth-value",
        "header-cookie-value",
        "header-set-cookie-value",
        "header-token-value",
        "cookie-session-value",
        "body-pw-value",
        "body-secret-value",
        "extra-token-value",
        "query-token-value",
        "url-pw-value",
      ]) {
        expect(raw).not.toContain(secret);
      }

      const event = receiver.bodies
        .flatMap(parseEnvelope)
        .find((item) => item.header.type === "event")?.payload;
      expect(event?.request?.headers?.["User-Agent"]).toBe("probe-agent");
      expect(event?.request?.headers?.Authorization).toBe("[Filtered]");
      expect(event?.request?.data?.name).toBe("kept");
      expect(event?.extra?.note).toBe("kept");
      expect(event?.request?.query_string).toContain("page=2");
      expect(event?.request?.url).toContain("ok=1");
    });
  });

  describe("USE_SENTRY_LOGGING", () => {
    it("still mirrors logger lines to the receiver when set", async () => {
      await runProbe({env: {SENTRY_DSN: receiver.dsn, USE_SENTRY_LOGGING: "true"}, mode: "log"});
      const logs = receiver.bodies
        .flatMap(parseEnvelope)
        .filter((item) => item.header.type === "log")
        .flatMap((item) => item.payload.items ?? []);
      expect(logs.map((entry) => entry.body)).toEqual(["probe log line", "probe sdk log"]);
      expect(receiver.bodies.join("\n")).not.toContain("log-attr-token-value");
    });

    it("does not mirror logger lines when unset", async () => {
      await runProbe({env: {SENTRY_DSN: receiver.dsn}, mode: "log"});
      expect(receiver.bodies.length).toBeGreaterThan(0);
      const bodies = receiver.bodies
        .flatMap(parseEnvelope)
        .filter((item) => item.header.type === "log")
        .flatMap((item) => item.payload.items ?? [])
        .map((entry) => entry.body);
      // The probe also logs through the SDK directly, which USE_SENTRY_LOGGING does not gate.
      expect(bodies).toEqual(["probe sdk log"]);
    });
  });
});
