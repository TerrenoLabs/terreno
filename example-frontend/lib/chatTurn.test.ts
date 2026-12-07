import {describe, expect, it} from "bun:test";

import {createChatTurn} from "./chatTurn";

const isSettled = async (promise: Promise<void>): Promise<boolean> => {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  return settled;
};

describe("createChatTurn", () => {
  it("starts neither sent nor released", () => {
    const turn = createChatTurn();

    expect(turn.isSent()).toBe(false);
    expect(turn.isReleased()).toBe(false);
  });

  it("marks a turn released as soon as release is called, before it is sent", () => {
    const turn = createChatTurn();

    void turn.release();

    expect(turn.isReleased()).toBe(true);
    expect(turn.isSent()).toBe(false);
  });

  it("settles a release at once for a turn already sent", async () => {
    const turn = createChatTurn();
    turn.markSent();

    expect(await isSettled(turn.release())).toBe(true);
  });

  it("holds a release until a turn still in setup sends its request", async () => {
    const turn = createChatTurn();

    const released = turn.release();
    expect(await isSettled(released)).toBe(false);

    turn.markSent();
    expect(await isSettled(released)).toBe(true);
  });

  it("settles a release once a turn that never sent ends", async () => {
    const turn = createChatTurn();

    const released = turn.release();
    turn.markEnded();

    expect(await isSettled(released)).toBe(true);
    expect(turn.isSent()).toBe(false);
  });
});
