import {describe, expect, it} from "bun:test";

import {applyToOpenChat, type ChatSelection, promptTargetFor} from "@/lib/chatSelection";

/** A promise the test settles by hand. */
const deferred = <T>(): {promise: Promise<T>; resolve: (value: T) => void} => {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return {promise, resolve};
};

describe("promptTargetFor", () => {
  it("sends into the open conversation when the chat did not change", () => {
    const chat = {historyId: "a", session: 1};
    expect(promptTargetFor({current: chat, interrupt: false, typedIn: chat})).toBe("conversation");
  });

  it("sends a prompt typed in a chat the user left to that chat on its own", () => {
    expect(
      promptTargetFor({
        current: {historyId: "b", session: 2},
        interrupt: false,
        typedIn: {historyId: "a", session: 1},
      })
    ).toBe("detached");
  });

  it("never sends a prompt typed in a new chat into the chat opened after it", () => {
    expect(
      promptTargetFor({
        current: {historyId: "b", session: 2},
        interrupt: false,
        typedIn: {session: 1},
      })
    ).toBe("detached");
  });

  it("drops a Send now typed in a chat the user left", () => {
    expect(
      promptTargetFor({
        current: {historyId: "b", session: 2},
        interrupt: true,
        typedIn: {historyId: "a", session: 1},
      })
    ).toBe("dropped");
  });

  it("drops a prompt typed in a chat the user deleted while it was prepared", () => {
    expect(
      promptTargetFor({
        current: {session: 2},
        deletedHistoryIds: new Set(["a"]),
        interrupt: false,
        typedIn: {historyId: "a", session: 1},
      })
    ).toBe("dropped");
  });

  it("still sends a prompt typed in a chat that was not deleted to that chat", () => {
    expect(
      promptTargetFor({
        current: {session: 2},
        deletedHistoryIds: new Set(["b"]),
        interrupt: false,
        typedIn: {historyId: "a", session: 1},
      })
    ).toBe("detached");
  });

  it("drops a prompt when another account signed in while it was prepared", () => {
    for (const interrupt of [false, true]) {
      expect(
        promptTargetFor({
          current: {account: 2, historyId: "a", session: 1},
          interrupt,
          typedIn: {account: 1, historyId: "a", session: 1},
        })
      ).toBe("dropped");
    }
  });

  it("sends into the conversation when the user went back to the chat it was typed in", () => {
    expect(
      promptTargetFor({
        current: {historyId: "a", session: 3},
        interrupt: true,
        typedIn: {historyId: "a", session: 1},
      })
    ).toBe("conversation");
  });
});

describe("applyToOpenChat", () => {
  it("applies a result that arrives while the same chat is open", async () => {
    const selection: ChatSelection = {historyId: "a", session: 1};
    const applied: string[] = [];
    const isApplied = await applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: async () => "saved",
    });
    expect(isApplied).toBe(true);
    expect(applied).toEqual(["saved"]);
  });

  it("ignores a history refresh that resolves after the user switched chats", async () => {
    let selection: ChatSelection = {historyId: "a", session: 1};
    const load = deferred<string>();
    const applied: string[] = [];
    const pending = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: () => load.promise,
    });
    selection = {historyId: "b", session: 2};
    load.resolve("chat a");
    expect(await pending).toBe(false);
    expect(applied).toEqual([]);
  });

  it("ignores a refresh that resolves after a newer turn started in the same chat", async () => {
    let selection: ChatSelection = {historyId: "a", session: 1, turn: 1};
    const load = deferred<string>();
    const applied: string[] = [];
    const pending = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: () => load.promise,
    });
    // The user answered or sent again: the stale copy must not replace the new turn's reply.
    selection = {historyId: "a", session: 1, turn: 2};
    load.resolve("before the new turn");
    expect(await pending).toBe(false);
    expect(applied).toEqual([]);
  });

  it("ignores a refresh when the user left and came back while it loaded", async () => {
    let selection: ChatSelection = {historyId: "a", session: 1};
    const load = deferred<string>();
    const applied: string[] = [];
    const pending = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: () => load.promise,
    });
    selection = {historyId: "a", session: 3};
    load.resolve("chat a");
    expect(await pending).toBe(false);
    expect(applied).toEqual([]);
  });

  it("ignores a result that resolves after another account signed in", async () => {
    let selection: ChatSelection = {account: 1, historyId: "a", session: 1};
    const load = deferred<string>();
    const applied: string[] = [];
    const pending = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: () => load.promise,
    });
    selection = {account: 2, historyId: "a", session: 1};
    load.resolve("the first account's");
    expect(await pending).toBe(false);
    expect(applied).toEqual([]);
  });

  it("applies a chat-scoped result after a newer turn started in the same chat", async () => {
    let selection: ChatSelection = {historyId: "a", session: 1, turn: 1};
    const load = deferred<string>();
    const applied: string[] = [];
    const pending = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => selection,
      load: () => load.promise,
      scope: "chat",
    });
    // A vote on a saved reply still holds when the user sent again meanwhile.
    selection = {historyId: "a", session: 1, turn: 2};
    load.resolve("vote");
    expect(await pending).toBe(true);
    expect(applied).toEqual(["vote"]);
  });

  it("applies nothing and rethrows when the load is refused", async () => {
    const applied: string[] = [];
    const refused = applyToOpenChat({
      apply: (value: string) => applied.push(value),
      getSelection: () => ({historyId: "a", session: 1}),
      load: async (): Promise<string> => {
        throw new Error("403");
      },
      scope: "chat",
    });
    await expect(refused).rejects.toThrow("403");
    expect(applied).toEqual([]);
  });
});
