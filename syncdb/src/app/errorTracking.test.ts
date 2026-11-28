import {afterEach, beforeEach, describe, expect, it} from "bun:test";

import {ApiError} from "../api/apiError";
import {
  captureApiError,
  type ErrorTrackingSdk,
  initErrorTracking,
  isExternalTrackingDisabled,
  redactSensitiveEvent,
} from "./errorTracking";

interface SdkInitOptions {
  beforeSend: (event: object, hint?: {originalException?: unknown}) => unknown;
  [key: string]: unknown;
}

interface FakeSdk extends ErrorTrackingSdk {
  captured: {context?: Record<string, unknown>; error: unknown}[];
  initCalls: SdkInitOptions[];
}

/** A Sentry-shaped SDK double: the only boundary the helper crosses. */
const createFakeSdk = ({initialized = false}: {initialized?: boolean} = {}): FakeSdk => {
  const sdk: FakeSdk = {
    captured: [],
    captureException: (error) => {
      sdk.captured.push({context: scopeContext, error});
    },
    init: (options) => {
      sdk.initCalls.push(options as SdkInitOptions);
    },
    initCalls: [],
    isInitialized: () => initialized,
    withScope: (callback) => {
      scopeContext = {};
      callback({
        setContext: (name, context) => {
          scopeContext = {...scopeContext, [name]: context};
        },
      });
      scopeContext = undefined;
    },
  };
  let scopeContext: Record<string, unknown> | undefined;
  return sdk;
};

const ENV_KEYS = [
  "EXPO_PUBLIC_SENTRY_DSN",
  "EXPO_PUBLIC_SENTRY_ENVIRONMENT",
  "EXPO_PUBLIC_SENTRY_RELEASE",
] as const;

const setPierConfig = (config: unknown): void => {
  (globalThis as {__PIER_CONFIG__?: unknown}).__PIER_CONFIG__ = config;
};

describe("initErrorTracking", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    setPierConfig(undefined);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    setPierConfig(undefined);
  });

  describe("DSN", () => {
    it("does nothing without a DSN", () => {
      const sdk = createFakeSdk();
      expect(initErrorTracking({platform: "web", sdk})).toBe(false);
      expect(sdk.initCalls).toHaveLength(0);
    });

    it("treats a blank DSN as none", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_DSN = "   ";
      expect(initErrorTracking({platform: "web", sdk})).toBe(false);
      expect(sdk.initCalls).toHaveLength(0);
    });

    it("on web reads the runtime config from /pier-config.js before the build-time variable", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_DSN = "https://build@errors.example/1";
      setPierConfig({
        env: "staging",
        public: {EXPO_PUBLIC_SENTRY_DSN: "https://runtime@errors.example/2"},
      });
      expect(initErrorTracking({platform: "web", sdk})).toBe(true);
      expect(sdk.initCalls[0].dsn).toBe("https://runtime@errors.example/2");
    });

    it("on web falls back to EXPO_PUBLIC_SENTRY_DSN when the runtime config has none", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_DSN = "https://build@errors.example/1";
      setPierConfig({env: "staging", public: {EXPO_PUBLIC_API_URL: "https://api.example"}});
      expect(initErrorTracking({platform: "web", sdk})).toBe(true);
      expect(sdk.initCalls[0].dsn).toBe("https://build@errors.example/1");
    });

    it("on native reads only EXPO_PUBLIC_SENTRY_DSN, never a runtime config", () => {
      const sdk = createFakeSdk();
      setPierConfig({public: {EXPO_PUBLIC_SENTRY_DSN: "https://runtime@errors.example/2"}});
      expect(initErrorTracking({platform: "native", sdk})).toBe(false);

      process.env.EXPO_PUBLIC_SENTRY_DSN = "https://build@errors.example/1";
      expect(initErrorTracking({platform: "native", sdk})).toBe(true);
      expect(sdk.initCalls[0].dsn).toBe("https://build@errors.example/1");
    });

    it("lets the dsn option beat both sources", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_DSN = "https://build@errors.example/1";
      initErrorTracking({dsn: "https://option@errors.example/3", platform: "web", sdk});
      expect(sdk.initCalls[0].dsn).toBe("https://option@errors.example/3");
    });
  });

  describe("defaults", () => {
    it("turns off personal data and tracing", () => {
      const sdk = createFakeSdk();
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[0].sendDefaultPii).toBe(false);
      expect(sdk.initCalls[0].tracesSampleRate).toBe(0);
    });

    it("takes the environment from the option, the runtime config, then NODE_ENV", () => {
      const sdk = createFakeSdk();
      initErrorTracking({
        dsn: "https://k@errors.example/1",
        environment: "from-option",
        platform: "web",
        sdk,
      });
      expect(sdk.initCalls[0].environment).toBe("from-option");

      setPierConfig({env: "staging", public: {}});
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[1].environment).toBe("staging");

      setPierConfig(undefined);
      const savedNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      } finally {
        process.env.NODE_ENV = savedNodeEnv;
      }
      expect(sdk.initCalls[2].environment).toBe("production");
    });

    it("on web prefers the runtime environment over a value baked into the build", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT = "built-as-staging";
      setPierConfig({env: "production", public: {}});
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[0].environment).toBe("production");

      setPierConfig({env: "production", public: {EXPO_PUBLIC_SENTRY_ENVIRONMENT: "canary"}});
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[1].environment).toBe("canary");
    });

    it("on native takes the environment from the build-time variable", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_ENVIRONMENT = "production";
      setPierConfig({env: "ignored", public: {}});
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "native", sdk});
      expect(sdk.initCalls[0].environment).toBe("production");
    });

    it("takes the release from the option, the runtime config, then EXPO_PUBLIC_SENTRY_RELEASE", () => {
      const sdk = createFakeSdk();
      process.env.EXPO_PUBLIC_SENTRY_RELEASE = "build-env";
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[0].release).toBe("build-env");

      setPierConfig({public: {EXPO_PUBLIC_SENTRY_RELEASE: "20261128010203-abcd1234"}});
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      expect(sdk.initCalls[1].release).toBe("20261128010203-abcd1234");

      initErrorTracking({
        dsn: "https://k@errors.example/1",
        platform: "web",
        release: "option-1",
        sdk,
      });
      expect(sdk.initCalls[2].release).toBe("option-1");
    });

    it("passes sentryOptions through but never replaces the redaction hook", () => {
      const sdk = createFakeSdk();
      initErrorTracking({
        dsn: "https://k@errors.example/1",
        platform: "web",
        sdk,
        sentryOptions: {ignoreErrors: ["ResizeObserver"], tracesSampleRate: 0.25},
      });
      const options = sdk.initCalls[0];
      expect(options.ignoreErrors).toEqual(["ResizeObserver"]);
      expect(options.tracesSampleRate).toBe(0.25);
      expect(options.beforeSend({request: {headers: {Authorization: "Bearer x"}}})).toEqual({
        request: {headers: {Authorization: "[Filtered]"}},
      });
    });
  });

  describe("redaction", () => {
    it("filters credentials from the event before it is sent", () => {
      const sdk = createFakeSdk();
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      const sent = sdk.initCalls[0].beforeSend({
        breadcrumbs: [{category: "navigation", data: {to: "/resetPassword?token=abc123&ok=1"}}],
        extra: {sessionToken: "t-1"},
        request: {
          cookies: {session: "s-1"},
          data: {password: "p-1", title: "kept"},
          headers: {Accept: "*/*", Authorization: "Bearer a-1", Cookie: "c=1", "Set-Cookie": "c=2"},
          url: "https://app.example/reset?resetToken=r-1",
        },
      });
      expect(sent).toEqual({
        breadcrumbs: [{category: "navigation", data: {to: "/resetPassword?token=[Filtered]&ok=1"}}],
        extra: {sessionToken: "[Filtered]"},
        request: {
          cookies: "[Filtered]",
          data: {password: "[Filtered]", title: "kept"},
          headers: {
            Accept: "*/*",
            Authorization: "[Filtered]",
            Cookie: "[Filtered]",
            "Set-Cookie": "[Filtered]",
          },
          url: "https://app.example/reset?resetToken=[Filtered]",
        },
      });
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

    it("drops anything nested deeper than the cap", () => {
      let nested: Record<string, unknown> = {leaf: "kept-text"};
      for (let i = 0; i < 20; i++) {
        nested = {child: nested};
      }
      expect(JSON.stringify(redactSensitiveEvent(nested))).not.toContain("kept-text");
    });
  });

  describe("api errors the server marked", () => {
    it("drops an unhandled ApiError that disables external tracking, and keeps others", () => {
      const sdk = createFakeSdk();
      initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk});
      const {beforeSend} = sdk.initCalls[0];
      const quiet = new ApiError({
        data: {disableExternalErrorTracking: true, title: "Expected"},
        status: 409,
      });
      const loud = new ApiError({data: {title: "Boom"}, status: 500});
      expect(beforeSend({message: "m"}, {originalException: quiet})).toBeNull();
      expect(beforeSend({message: "m"}, {originalException: loud})).toEqual({message: "m"});
    });
  });

  describe("lifecycle", () => {
    it("leaves an SDK the app already initialized alone", () => {
      const sdk = createFakeSdk({initialized: true});
      expect(initErrorTracking({dsn: "https://k@errors.example/1", platform: "web", sdk})).toBe(
        true
      );
      expect(sdk.initCalls).toHaveLength(0);
    });

    it("does nothing when the SDK is unavailable, as with the empty module Metro substitutes in Expo Go", () => {
      const sdk = {} as unknown as ErrorTrackingSdk;
      expect(initErrorTracking({dsn: "https://k@errors.example/1", platform: "native", sdk})).toBe(
        false
      );
    });
  });
});

describe("captureApiError", () => {
  const apiError = (data: Record<string, unknown>, status = 500): ApiError =>
    new ApiError({data: {title: "Boom", ...data}, status});

  it("reports an error the server did not mark, with its status and payload as context", () => {
    const sdk = createFakeSdk();
    expect(captureApiError(apiError({detail: "d"}), {sdk})).toBe(true);
    expect(sdk.captured).toHaveLength(1);
    expect(sdk.captured[0].error).toBeInstanceOf(ApiError);
    expect(sdk.captured[0].context).toEqual({
      apiError: {data: {detail: "d", title: "Boom"}, status: 500},
    });
  });

  it("attaches the caller's request context next to the error payload", () => {
    const sdk = createFakeSdk();
    captureApiError(apiError({}), {request: {endpointInfo: "GET /todos"}, sdk});
    expect(sdk.captured[0].context).toEqual({
      apiError: {data: {title: "Boom"}, status: 500},
      request: {endpointInfo: "GET /todos"},
    });
  });

  it("skips an error the server marked disableExternalErrorTracking", () => {
    const sdk = createFakeSdk();
    expect(captureApiError(apiError({disableExternalErrorTracking: true}), {sdk})).toBe(false);
    expect(captureApiError(apiError({meta: {disableExternalErrorTracking: true}}), {sdk})).toBe(
      false
    );
    expect(sdk.captured).toHaveLength(0);
  });

  it("does nothing when the SDK is the empty module Metro substitutes in Expo Go", () => {
    const sdk = {} as unknown as ErrorTrackingSdk;
    expect(captureApiError(apiError({}), {sdk})).toBe(false);
  });

  it("reports only a literal true", () => {
    expect(isExternalTrackingDisabled(apiError({disableExternalErrorTracking: "yes"}))).toBe(false);
    expect(isExternalTrackingDisabled(apiError({disableExternalErrorTracking: false}))).toBe(false);
    expect(isExternalTrackingDisabled(apiError({disableExternalErrorTracking: true}))).toBe(true);
  });
});
