import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";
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

// Answers each access route from the table; a missing route fails the test loudly.
const installFetch = (routes: Record<string, Answer>): void => {
  globalThis.fetch = (async (input: unknown): Promise<Response> => {
    const path = String(input).split("/document-links/access/")[1] ?? "";
    paths.push(path);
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
});
