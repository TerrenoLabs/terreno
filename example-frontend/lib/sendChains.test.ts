import {describe, expect, it} from "bun:test";

import {createSendChains, sendChainKeys} from "@/lib/sendChains";

/** Whether `promise` settles within a few turns of the event loop. */
const settlesSoon = async (promise: Promise<void>): Promise<boolean> => {
  let isSettled = false;
  void promise.then(() => {
    isSettled = true;
  });
  for (let turn = 0; turn < 5; turn += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  return isSettled;
};

describe("createSendChains", () => {
  it("lets a plain send in another chat go while a file read stalls in the first", async () => {
    const chains = createSendChains();
    // Chat A's prompt is still reading its attachment: it never releases in this test.
    chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const other = chains.enter(sendChainKeys({historyId: "b", session: 2}));
    expect(await settlesSoon(other.previous)).toBe(true);
  });

  it("keeps a Send now in the same chat behind the prompt still preparing", async () => {
    const chains = createSendChains();
    const first = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const sendNow = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    expect(await settlesSoon(sendNow.previous)).toBe(false);
    first.release();
    expect(await settlesSoon(sendNow.previous)).toBe(true);
  });

  it("orders a new chat's prompts when its id lands between them", async () => {
    const chains = createSendChains();
    const first = chains.enter(sendChainKeys({session: 3}));
    const second = chains.enter(sendChainKeys({historyId: "new", session: 3}));
    expect(await settlesSoon(second.previous)).toBe(false);
    first.release();
    expect(await settlesSoon(second.previous)).toBe(true);
  });

  it("orders a chat left and opened again behind its earlier prompt", async () => {
    const chains = createSendChains();
    const first = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const back = chains.enter(sendChainKeys({historyId: "a", session: 4}));
    expect(await settlesSoon(back.previous)).toBe(false);
    first.release();
    expect(await settlesSoon(back.previous)).toBe(true);
  });

  it("keeps a three-prompt chain in order when the middle one releases first", async () => {
    const chains = createSendChains();
    const first = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const second = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const third = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    second.release();
    expect(await settlesSoon(third.previous)).toBe(false);
    first.release();
    expect(await settlesSoon(third.previous)).toBe(true);
  });

  it("orders a chat reopened after its id landed behind a prompt entered before the id was known", async () => {
    const chains = createSendChains();
    // A new chat's prompt still reads its files; only its session is known.
    const first = chains.enter(sendChainKeys({session: 1}));
    // The chat's id lands while it prepares.
    chains.linkChat({historyId: "landed", session: 1});
    // The user leaves and opens the chat again, then presses Send now.
    const sendNow = chains.enter(sendChainKeys({historyId: "landed", session: 2}));
    expect(await settlesSoon(sendNow.previous)).toBe(false);
    first.release();
    expect(await settlesSoon(sendNow.previous)).toBe(true);
  });

  it("keeps a chat's own earlier prompt in order when its session is linked to it", async () => {
    const chains = createSendChains();
    const earlier = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const preparing = chains.enter(sendChainKeys({session: 2}));
    chains.linkChat({historyId: "a", session: 2});
    const later = chains.enter(sendChainKeys({historyId: "a", session: 3}));
    preparing.release();
    expect(await settlesSoon(later.previous)).toBe(false);
    earlier.release();
    expect(await settlesSoon(later.previous)).toBe(true);
  });

  it("links nothing when the session holds no prompt, and lets the linked key go", async () => {
    const chains = createSendChains();
    chains.linkChat({historyId: "idle", session: 1});
    expect(chains.size()).toBe(0);
    const first = chains.enter(sendChainKeys({session: 2}));
    chains.linkChat({historyId: "b", session: 2});
    expect(chains.size()).toBe(2);
    first.release();
    await settlesSoon(Promise.resolve());
    expect(chains.size()).toBe(0);
  });

  it("lets every key go once its prompts are handed off", async () => {
    const chains = createSendChains();
    const first = chains.enter(sendChainKeys({historyId: "a", session: 1}));
    const second = chains.enter(sendChainKeys({historyId: "b", session: 2}));
    expect(chains.size()).toBe(4);
    first.release();
    second.release();
    await settlesSoon(Promise.resolve());
    expect(chains.size()).toBe(0);
  });

  it("remembers the chat a session turned out to be, with or without a prompt in it", () => {
    const chains = createSendChains();
    expect(chains.chatOf(1)).toBeUndefined();
    chains.linkChat({historyId: "a", session: 1});
    expect(chains.chatOf(1)).toBe("a");
    expect(chains.chatOf(2)).toBeUndefined();
  });
});
