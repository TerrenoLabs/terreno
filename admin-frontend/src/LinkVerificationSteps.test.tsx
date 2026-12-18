import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {act, fireEvent} from "@testing-library/react-native";
import React from "react";
import {renderWithTheme} from "../../ui/src/test-utils";
import {LinkVerificationSteps, type VerifiedAccess} from "./LinkVerificationSteps";

const API = "http://api.test";
const TOKEN = "tok-verify";

type Answer = {body: unknown; status: number} | "network";

const answer = (reply: Answer): Response => {
  if (reply === "network") {
    throw new TypeError("Network request failed");
  }
  return new Response(JSON.stringify(reply.body), {
    headers: {"content-type": "application/json"},
    status: reply.status,
  });
};

let realFetch: typeof globalThis.fetch;
let paths: string[] = [];
let requests: Array<{body: string; url: string}> = [];

// Answers each access route from the table; a missing route fails the test loudly.
const installFetch = (routes: Record<string, Answer>): void => {
  globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = String(input).split("/document-links/access/")[1] ?? "";
    paths.push(path);
    requests.push({body: typeof init?.body === "string" ? init.body : "", url: String(input)});
    const reply = routes[path];
    if (!reply) {
      throw new Error(`unexpected request ${String(input)}`);
    }
    return answer(reply);
  }) as typeof globalThis.fetch;
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const renderSteps = (): {
  locked: Array<string | undefined>;
  utils: ReturnType<typeof renderWithTheme>;
  verified: VerifiedAccess[];
} => {
  const locked: Array<string | undefined> = [];
  const verified: VerifiedAccess[] = [];
  const utils = renderWithTheme(
    <LinkVerificationSteps
      apiBaseUrl={API}
      onLocked={(refusal) => locked.push(refusal)}
      onVerified={(access) => verified.push(access)}
      token={TOKEN}
    />
  );
  return {locked, utils, verified};
};

const sendCode = async (utils: ReturnType<typeof renderWithTheme>): Promise<void> => {
  fireEvent.changeText(utils.getByTestId("share-email-input"), "r@example.com");
  fireEvent.press(utils.getByTestId("share-send-code-button"));
  await flush();
};

const textOf = (node: {props: {children?: unknown}}): string =>
  [node.props.children].flat(Infinity).join("");

describe("LinkVerificationSteps", () => {
  let warn: ReturnType<typeof spyOn>;

  beforeEach(() => {
    realFetch = globalThis.fetch;
    paths = [];
    requests = [];
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    warn.mockRestore();
  });

  it("sends nothing until an email is entered", async () => {
    installFetch({});
    const {utils} = renderSteps();
    fireEvent.press(utils.getByTestId("share-send-code-button"));
    await flush();
    expect(paths).toEqual([]);
    expect(utils.queryByTestId("share-sent-text")).toBeNull();
  });

  it("shows a retry message when the code request cannot reach the API", async () => {
    installFetch({start: "network"});
    const {utils} = renderSteps();
    await sendCode(utils);
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not send the code. Please try again."
    );
    expect(utils.queryByTestId("share-sent-text")).toBeNull();
  });

  it("shows a retry message when the code request answers an error", async () => {
    installFetch({start: {body: {title: "Server error"}, status: 500}});
    const {utils} = renderSteps();
    await sendCode(utils);
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not send the code. Please try again."
    );
  });

  it("verifies nothing until a code is entered", async () => {
    installFetch({start: {body: {data: {sent: true}}, status: 202}});
    const {utils, verified} = renderSteps();
    await sendCode(utils);
    fireEvent.press(utils.getByTestId("share-verify-button"));
    await flush();
    expect(paths).toEqual(["start"]);
    expect(verified).toEqual([]);
  });

  it("says the code didn't work when the status recheck cannot reach the API", async () => {
    installFetch({
      start: {body: {data: {sent: true}}, status: 202},
      status: "network",
      verify: {body: {title: "Invalid code"}, status: 400},
    });
    const {locked, utils} = renderSteps();
    await sendCode(utils);
    fireEvent.changeText(utils.getByTestId("share-code-input"), "000000");
    fireEvent.press(utils.getByTestId("share-verify-button"));
    await flush();
    expect(paths).toEqual(["start", "verify", "status"]);
    expect(textOf(utils.getByTestId("share-error-text"))).toBe("That code didn't work");
    expect(locked).toEqual([]);
  });

  it("ends the flow when the wrong code locked the link", async () => {
    installFetch({
      start: {body: {data: {sent: true}}, status: 202},
      status: {body: {meta: {status: "locked"}, status: 410, title: "Link locked"}, status: 410},
      verify: {body: {title: "Invalid code"}, status: 400},
    });
    const {locked, utils} = renderSteps();
    await sendCode(utils);
    fireEvent.changeText(utils.getByTestId("share-code-input"), "000000");
    fireEvent.press(utils.getByTestId("share-verify-button"));
    await flush();
    expect(locked).toEqual(["locked"]);
  });

  it("shows a retry message when verifying cannot reach the API", async () => {
    installFetch({start: {body: {data: {sent: true}}, status: 202}, verify: "network"});
    const {utils, verified} = renderSteps();
    await sendCode(utils);
    fireEvent.changeText(utils.getByTestId("share-code-input"), "123456");
    fireEvent.press(utils.getByTestId("share-verify-button"));
    await flush();
    expect(textOf(utils.getByTestId("share-error-text"))).toBe(
      "Could not verify the code. Please try again."
    );
    expect(verified).toEqual([]);
  });

  describe("security", () => {
    const EMAIL = "r@example.com";
    const CODE = "654321";
    const SECRETS = [TOKEN, EMAIL, CODE];

    // Fills the code step and presses Verify; used after sendCode.
    const enterCode = async (
      utils: ReturnType<typeof renderWithTheme>,
      code: string = CODE
    ): Promise<void> => {
      fireEvent.changeText(utils.getByTestId("share-code-input"), code);
      fireEvent.press(utils.getByTestId("share-verify-button"));
      await flush();
    };

    // Serializes the rendered tree with the typed email normalized, so two runs compare equal
    // exactly when the recipient sees the same screen.
    const screenOf = (utils: ReturnType<typeof renderWithTheme>, email: string): string =>
      JSON.stringify(utils.toJSON()).split(email).join("<email>");

    it("clears the code field after a wrong code", async () => {
      installFetch({
        start: {body: {data: {sent: true}}, status: 202},
        status: {body: {data: {kind: "share", status: "active"}}, status: 200},
        verify: {body: {title: "Invalid code"}, status: 400},
      });
      const {utils} = renderSteps();
      await sendCode(utils);
      await enterCode(utils);
      expect(textOf(utils.getByTestId("share-error-text"))).toBe("That code didn't work");
      expect(utils.getByTestId("share-code-input").props.value).toBe("");
    });

    it("clears the code field when verifying cannot reach the API", async () => {
      installFetch({start: {body: {data: {sent: true}}, status: 202}, verify: "network"});
      const {utils} = renderSteps();
      await sendCode(utils);
      await enterCode(utils);
      expect(utils.getByTestId("share-error-text")).toBeDefined();
      expect(utils.getByTestId("share-code-input").props.value).toBe("");
    });

    it("sends the token, email and code only in POST bodies, never in a URL", async () => {
      installFetch({
        start: {body: {data: {sent: true}}, status: 202},
        verify: {body: {data: {link: {}, session: "sess-x"}}, status: 200},
      });
      const {utils, verified} = renderSteps();
      await sendCode(utils);
      await enterCode(utils);
      expect(verified).toHaveLength(1);
      expect(requests.map((r) => r.url)).toEqual([
        `${API}/document-links/access/start`,
        `${API}/document-links/access/verify`,
      ]);
      expect(JSON.parse(requests[1].body)).toEqual({code: CODE, email: EMAIL, token: TOKEN});
      for (const secret of SECRETS) {
        expect(requests.every((r) => !decodeURIComponent(r.url).includes(secret))).toBe(true);
      }
    });

    it("shows the same screen whether or not the email matched the link", async () => {
      // The server answers 202 either way; a body that differs must not change the screen.
      installFetch({start: {body: {data: {sent: true}}, status: 202}});
      const matched = renderSteps();
      await sendCode(matched.utils);
      const matchedScreen = screenOf(matched.utils, EMAIL);
      matched.utils.unmount();

      installFetch({
        start: {body: {data: {matched: false, sent: false}, title: "No match"}, status: 202},
      });
      const other = renderSteps();
      await sendCode(other.utils);
      expect(screenOf(other.utils, EMAIL)).toBe(matchedScreen);
      expect(textOf(other.utils.getByTestId("share-sent-text"))).toBe(
        "If that address matches, we sent a code. It expires in 10 minutes."
      );
    });

    it("answers every rejected code with the same message, whatever the status", async () => {
      const screens: string[] = [];
      for (const status of [400, 403, 404]) {
        installFetch({
          start: {body: {data: {sent: true}}, status: 202},
          status: {body: {data: {kind: "share", status: "active"}}, status: 200},
          verify: {body: {title: `Refused ${status}`}, status},
        });
        const {utils} = renderSteps();
        await sendCode(utils);
        await enterCode(utils);
        expect(textOf(utils.getByTestId("share-error-text"))).toBe("That code didn't work");
        screens.push(screenOf(utils, EMAIL));
        utils.unmount();
      }
      expect(new Set(screens).size).toBe(1);
    });

    it("writes the token, email and code to no log", async () => {
      const spies = (["debug", "error", "info", "log"] as const).map((level) =>
        spyOn(console, level).mockImplementation(() => undefined)
      );
      try {
        installFetch({start: "network"});
        const first = renderSteps();
        await sendCode(first.utils);
        first.utils.unmount();
        installFetch({
          start: {body: {data: {sent: true}}, status: 202},
          status: "network",
          verify: "network",
        });
        const second = renderSteps();
        await sendCode(second.utils);
        await enterCode(second.utils);
        const logged = [warn, ...spies]
          .flatMap((spy) => spy.mock.calls)
          .map((args) => Bun.inspect(args))
          .join("\n");
        // The failures were logged, so the check below reads real output.
        expect(warn.mock.calls.length).toBeGreaterThan(0);
        for (const secret of SECRETS) {
          expect(logged).not.toContain(secret);
        }
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    it("stores the token, email and code nowhere on the device", async () => {
      const writes: string[] = [];
      const store = {
        clear: (): void => undefined,
        getItem: (): null => null,
        key: (): null => null,
        length: 0,
        removeItem: (): void => undefined,
        setItem: (key: string, value: string): void => {
          writes.push(`${key}=${value}`);
        },
      };
      const globals = globalThis as {localStorage?: unknown; sessionStorage?: unknown};
      const hadLocal = "localStorage" in globals;
      const hadSession = "sessionStorage" in globals;
      const realLocal = globals.localStorage;
      const realSession = globals.sessionStorage;
      globals.localStorage = store;
      globals.sessionStorage = store;
      const asyncStore = AsyncStorage as unknown as Record<
        "mergeItem" | "multiSet" | "setItem",
        {mock: {calls: unknown[][]}}
      >;
      const before = {
        mergeItem: asyncStore.mergeItem.mock.calls.length,
        multiSet: asyncStore.multiSet.mock.calls.length,
        setItem: asyncStore.setItem.mock.calls.length,
      };
      try {
        installFetch({
          start: {body: {data: {sent: true}}, status: 202},
          status: {body: {data: {kind: "share", status: "active"}}, status: 200},
          verify: {body: {title: "Invalid code"}, status: 400},
        });
        const {utils} = renderSteps();
        await sendCode(utils);
        await enterCode(utils);
        const asyncWrites = (["mergeItem", "multiSet", "setItem"] as const).flatMap((name) =>
          asyncStore[name].mock.calls.slice(before[name]).map((args) => Bun.inspect(args))
        );
        const stored = [...writes, ...asyncWrites].join("\n");
        for (const secret of SECRETS) {
          expect(stored).not.toContain(secret);
        }
      } finally {
        if (hadLocal) {
          globals.localStorage = realLocal;
        } else {
          delete globals.localStorage;
        }
        if (hadSession) {
          globals.sessionStorage = realSession;
        } else {
          delete globals.sessionStorage;
        }
      }
    });
  });
});
