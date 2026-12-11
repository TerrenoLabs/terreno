import {describe, expect, it} from "bun:test";
import {act, renderHook} from "@testing-library/react-native";

import {usePromptChats} from "@/hooks/usePromptChats";
import type {ChatSelection} from "@/lib/chatSelection";

/** Whether `promise` settles within a few turns of the event loop. */
const settlesSoon = async (promise: Promise<void>): Promise<boolean> => {
  let isSettled = false;
  void promise.then(() => {
    isSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return isSettled;
};

interface ScreenState {
  chatSession: number;
  landedHistoryId?: string;
}

/**
 * Renders the hook as the AI screen does: the open chat session and the id the open chat's view
 * landed on. `show` moves the screen the way a send, a chat switch and a reopen move it.
 */
const renderScreen = (): {
  result: {current: ReturnType<typeof usePromptChats>};
  show: (state: ScreenState) => Promise<void>;
} => {
  const {rerender, result} = renderHook((state: ScreenState) => usePromptChats(state), {
    initialProps: {chatSession: 0} as ScreenState,
  });
  const show = async (state: ScreenState): Promise<void> => {
    await act(async () => {
      rerender(state);
    });
  };
  return {result, show};
};

describe("usePromptChats", () => {
  it("sends a prompt typed in a new chat to that chat after the user left and reopened it", async () => {
    const {result, show} = renderScreen();
    // Two prompts typed in a new chat with no id yet; the second still reads its file.
    const typedIn: ChatSelection = {account: 0, session: 0};
    const first = result.current.enter(typedIn);
    const second = result.current.enter(typedIn);
    expect(await settlesSoon(second.previous)).toBe(false);

    // The first goes out; the hook mints the chat's id and the view lands on it.
    first.release();
    await show({chatSession: 0, landedHistoryId: "h-new"});
    // The user opens another chat, then the new chat again.
    await show({chatSession: 1, landedHistoryId: "h-other"});
    await show({chatSession: 2, landedHistoryId: "h-new"});
    // A prompt typed in the reopened chat waits for the one still reading its file.
    const reopened = result.current.enter({account: 0, historyId: "h-new", session: 2});
    expect(await settlesSoon(reopened.previous)).toBe(false);

    // The file read finishes: the prompt goes to the reopened chat, not to a new one.
    expect(await settlesSoon(second.previous)).toBe(true);
    const current: ChatSelection = {account: 0, historyId: "h-new", session: 2};
    expect(result.current.route({current, interrupt: false, typedIn})).toEqual({
      target: "conversation",
    });
    // A Send now typed there goes to the reopened chat too.
    expect(result.current.route({current, interrupt: true, typedIn})).toEqual({
      target: "conversation",
    });
    // Deleted meanwhile: the prompt goes nowhere.
    expect(
      result.current.route({
        current,
        deletedHistoryIds: new Set(["h-new"]),
        interrupt: false,
        typedIn,
      })
    ).toEqual({target: "dropped"});
    second.release();
    expect(await settlesSoon(reopened.previous)).toBe(true);
  });

  it("sends a prompt typed in a new chat to that chat while another chat is open", async () => {
    const {result, show} = renderScreen();
    const typedIn: ChatSelection = {account: 0, session: 0};
    await show({chatSession: 0, landedHistoryId: "h-new"});
    await show({chatSession: 1, landedHistoryId: "h-other"});

    const current: ChatSelection = {account: 0, historyId: "h-other", session: 1};
    expect(result.current.route({current, interrupt: false, typedIn})).toEqual({
      historyId: "h-new",
      target: "detached",
    });
    expect(result.current.route({current, interrupt: true, typedIn})).toEqual({
      target: "dropped",
    });
  });

  it("sends every prompt of a chat that never showed an id to one new chat", async () => {
    const {result, show} = renderScreen();
    await show({chatSession: 1});
    const current: ChatSelection = {account: 0, session: 1};
    const first = result.current.route({
      current,
      interrupt: false,
      typedIn: {account: 0, session: 0},
    });
    expect(first.target).toBe("detached");
    const claimed = first.target === "detached" ? first.historyId : "";
    expect(claimed).toMatch(/^[0-9a-f]{24}$/);
    expect(
      result.current.route({current, interrupt: false, typedIn: {account: 0, session: 0}})
    ).toEqual({historyId: claimed, target: "detached"});
    // Another account's prompt is dropped, whatever its session learned.
    expect(
      result.current.route({current, interrupt: false, typedIn: {account: 1, session: 0}})
    ).toEqual({target: "dropped"});
  });

  it("sends a session's later prompt to the chat its send named before the chat showed", async () => {
    const {result, show} = renderScreen();
    // The conversation names the new chat's id at once, while its send checks the account.
    act(() => {
      result.current.linkChat({historyId: "h-named", session: 0});
    });
    // The user opens another chat before the view landed on it.
    await show({chatSession: 1, landedHistoryId: "h-other"});
    expect(
      result.current.route({
        current: {account: 0, historyId: "h-other", session: 1},
        interrupt: false,
        typedIn: {account: 0, session: 0},
      })
    ).toEqual({historyId: "h-named", target: "detached"});
  });
});
