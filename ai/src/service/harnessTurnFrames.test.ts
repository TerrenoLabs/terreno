import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import {logger} from "@terreno/api";
import mongoose from "mongoose";

import {registerHarnessEvent} from "../harness/models/harnessEvent";
import {FileAttachment} from "../models/fileAttachment";
import type {GptRouteOptions} from "../types";
import {HARNESS_EVENT_TYPES} from "../types/harness";
import {
  createFrameIds,
  framesOfEvent,
  parseEventCursor,
  replayTurn,
  signFrames,
  type TurnFrameState,
  turnTaskIdOfEvent,
} from "./harnessTurnFrames";

/** The conversation the files and frames under test belong to. */
const TEST_CONVERSATION_ID = new mongoose.Types.ObjectId();

const TURN = new mongoose.Types.ObjectId().toString();

const freshState = (isHoldingText = false): TurnFrameState => ({isHoldingText, sentText: ""});

const signingStorage = (): NonNullable<GptRouteOptions["fileStorageService"]> =>
  ({
    getSignedUrl: async (gcsKey: string): Promise<string> => `https://signed.test/${gcsKey}`,
  }) as unknown as NonNullable<GptRouteOptions["fileStorageService"]>;

describe("framesOfEvent", () => {
  it("appends text, and restarts the reply with replace when a retried request streams", () => {
    const state = freshState();

    const first = framesOfEvent({
      event: {payload: {requestKey: "a", text: "Hel"}, seq: 1, type: HARNESS_EVENT_TYPES.delta},
      state,
    });
    const second = framesOfEvent({
      event: {payload: {requestKey: "a", text: "lo"}, seq: 2, type: HARNESS_EVENT_TYPES.delta},
      state,
    });
    const retried = framesOfEvent({
      event: {payload: {requestKey: "b", text: "Hi"}, seq: 3, type: HARNESS_EVENT_TYPES.delta},
      state,
    });

    expect([first, second, retried]).toEqual([
      [{text: "Hel"}],
      [{text: "lo"}],
      [{replace: "text", text: "Hi"}],
    ]);
    expect(state.sentText).toBe("Hi");
  });

  it("holds text back for a blocks reply but still follows its request", () => {
    const state = freshState(true);

    const frames = framesOfEvent({
      event: {payload: {requestKey: "a", text: "v: 1"}, seq: 1, type: HARNESS_EVENT_TYPES.delta},
      state,
    });

    expect(frames).toEqual([]);
    expect(state).toEqual({isHoldingText: true, requestKey: "a", sentText: ""});
  });

  it("sends a tool call, then its stored image and file before its result, and the result's own media after", () => {
    const state = freshState();
    const started = framesOfEvent({
      event: {
        payload: {args: {q: 1}, toolCallId: "call_1", toolName: "lookup"},
        seq: 4,
        type: HARNESS_EVENT_TYPES.toolStarted,
      },
      state,
    });
    const finished = framesOfEvent({
      event: {
        payload: {
          outcome: {
            result: {
              value: {
                file: {filename: "a.csv", mimeType: "text/csv", url: "https://files.test/a.csv"},
                image: {mimeType: "image/png", url: "https://files.test/b.png"},
                storedFile: {
                  filename: "c.pdf",
                  gcsKey: "generated/c.pdf",
                  mimeType: "application/pdf",
                  url: "gs://c.pdf",
                },
                storedImage: {gcsKey: "generated/d.png", mimeType: "image/png", url: "gs://d.png"},
              },
            },
            status: "completed",
          },
          toolCallId: "call_1",
          toolName: "lookup",
        },
        seq: 5,
        type: HARNESS_EVENT_TYPES.toolFinished,
      },
      state,
    });

    expect(started).toEqual([{toolCall: {args: {q: 1}, toolCallId: "call_1", toolName: "lookup"}}]);
    expect(finished.map((frame) => Object.keys(frame)[0])).toEqual([
      "image",
      "file",
      "toolResult",
      "image",
      "file",
    ]);
    expect(finished[0]).toEqual({
      image: {
        gcsKey: "generated/d.png",
        mimeType: "image/png",
        toolCallId: "call_1",
        url: "gs://d.png",
      },
    });
    // Every media frame names the call whose result sent it, so parallel calls keep their own.
    expect(
      finished.flatMap((frame) => {
        const media =
          (frame as {file?: {toolCallId?: string}; image?: {toolCallId?: string}}).image ??
          (frame as {file?: {toolCallId?: string}}).file;
        return media ? [media.toolCallId] : [];
      })
    ).toEqual(["call_1", "call_1", "call_1", "call_1"]);
    const result = (finished[2] as {toolResult: {result: Record<string, unknown>}}).toolResult
      .result;
    expect(result).not.toHaveProperty("storedFile");
    expect(result).not.toHaveProperty("storedImage");
  });

  it("reports a failed tool call with its error and no media", () => {
    const frames = framesOfEvent({
      event: {
        payload: {
          outcome: {error: 'Tool "lookup" failed: boom', status: "failed"},
          toolCallId: "call_1",
          toolName: "lookup",
        },
        seq: 6,
        type: HARNESS_EVENT_TYPES.toolFinished,
      },
      state: freshState(),
    });

    expect(frames).toEqual([
      {
        toolResult: {
          result: 'Tool "lookup" failed: boom',
          toolCallId: "call_1",
          toolName: "lookup",
        },
      },
    ]);
  });

  it("sends the images the model returned inline in an answer, and nothing for other messages", () => {
    const answer = framesOfEvent({
      event: {
        payload: {
          message: {
            parts: [
              {text: "Here", type: "text"},
              {gcsKey: "generated/e.png", mediaType: "image/png", type: "file", url: "gs://e.png"},
              {mediaType: "application/pdf", type: "file", url: "gs://f.pdf"},
            ],
            role: "assistant",
          },
        },
        seq: 7,
        type: HARNESS_EVENT_TYPES.messageCreated,
      },
      state: freshState(),
    });
    const userMessage = framesOfEvent({
      event: {
        payload: {message: {parts: [], role: "user"}},
        seq: 8,
        type: HARNESS_EVENT_TYPES.messageCreated,
      },
      state: freshState(),
    });

    expect(answer).toEqual([
      {image: {gcsKey: "generated/e.png", mimeType: "image/png", url: "gs://e.png"}},
    ]);
    expect(userMessage).toEqual([]);
  });

  it("names the turn of an event from its own id or from the message it created", () => {
    expect(turnTaskIdOfEvent({turnTaskId: "own"})).toBe("own");
    expect(turnTaskIdOfEvent({message: {turnTaskId: new mongoose.Types.ObjectId(TURN)}})).toBe(
      TURN
    );
    expect(turnTaskIdOfEvent({})).toBeUndefined();
  });
});

describe("event cursors and frame ids", () => {
  it("parses seq and seq.k, and rejects anything else", () => {
    expect(parseEventCursor("41")).toEqual({index: 0, seq: 41});
    expect(parseEventCursor(" 41.2 ")).toEqual({index: 2, seq: 41});
    expect(parseEventCursor("41.x")).toBeUndefined();
    expect(parseEventCursor(undefined)).toBeUndefined();
    // Past MAX_SAFE_INTEGER a number cannot be told from its neighbors, so it names no event.
    expect(parseEventCursor("9007199254740993")).toBeUndefined();
    expect(parseEventCursor("41.9007199254740993")).toBeUndefined();
    expect(parseEventCursor("9007199254740991")).toEqual({index: 0, seq: 9007199254740991});
  });

  it("numbers each further frame of one event, and starts again for the next event", () => {
    const ids = createFrameIds();

    expect([ids(5).id, ids(5).id, ids(5).id, ids(6).id, ids(6).id]).toEqual([
      "5",
      "5.1",
      "5.2",
      "6",
      "6.1",
    ]);
  });
});

describe("signFrames", () => {
  const ownerId = new mongoose.Types.ObjectId();

  beforeEach(async () => {
    await FileAttachment.deleteMany({});
  });

  it("signs only the keys the chat's owner uploaded and never sends a gcsKey", async () => {
    await FileAttachment.create({
      filename: "mine.png",
      gcsKey: "uploads/mine.png",
      mimeType: "image/png",
      size: 1,
      url: "gs://mine.png",
      userId: ownerId,
    } as never);

    const frames = await signFrames({
      conversationId: TEST_CONVERSATION_ID,
      fileStorageService: signingStorage(),
      frames: [
        {image: {gcsKey: "uploads/mine.png", mimeType: "image/png", url: "gs://mine.png"}},
        {
          image: {
            gcsKey: "uploads/theirs.png",
            mimeType: "image/png",
            toolCallId: "call_2",
            url: "gs://theirs.png",
          },
        },
        {
          file: {
            filename: "mine.png",
            gcsKey: "uploads/mine.png",
            mimeType: "image/png",
            url: "gs://mine.png",
          },
        },
        {text: "unchanged"},
      ],
      ownerId,
    });

    expect(frames).toEqual([
      {image: {mimeType: "image/png", url: "https://signed.test/uploads/mine.png"}},
      {image: {mimeType: "image/png", toolCallId: "call_2", url: "gs://theirs.png"}},
      {
        file: {
          filename: "mine.png",
          mimeType: "image/png",
          url: "https://signed.test/uploads/mine.png",
        },
      },
      {text: "unchanged"},
    ]);
  });

  it("sends the stored URL, and logs only a ref, when storage fails to sign", async () => {
    const marker = "bucket-PHI-4471/patient-scan.png";
    await FileAttachment.create({
      filename: "mine.png",
      gcsKey: "uploads/mine.png",
      mimeType: "image/png",
      size: 1,
      url: "gs://mine.png",
      userId: ownerId,
    } as never);
    const logged: unknown[][] = [];
    const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(args);
      }) as never)
    );
    try {
      const frames = await signFrames({
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: {
          getSignedUrl: async (): Promise<string> => {
            throw new Error(`storage denied for ${marker}`);
          },
        } as unknown as GptRouteOptions["fileStorageService"],
        frames: [
          {image: {gcsKey: "uploads/mine.png", mimeType: "image/png", url: "gs://mine.png"}},
        ],
        ownerId,
      });

      expect(frames).toEqual([{image: {mimeType: "image/png", url: "gs://mine.png"}}]);
      expect(JSON.stringify(logged)).not.toContain(marker);
      expect(
        logged.some(([, meta]) => typeof (meta as {errorRef?: string})?.errorRef === "string")
      ).toBe(true);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });

  it("sends the stored URL without storage that signs, and passes frames without keys through", async () => {
    const plain = [{text: "hi"}];

    expect(
      await signFrames({
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: undefined,
        frames: plain,
        ownerId,
      })
    ).toBe(plain);
    expect(
      await signFrames({
        conversationId: TEST_CONVERSATION_ID,
        fileStorageService: undefined,
        frames: [{image: {gcsKey: "uploads/x.png", mimeType: "image/png", url: "gs://x.png"}}],
        ownerId,
      })
    ).toEqual([{image: {mimeType: "image/png", url: "gs://x.png"}}]);
  });
});

describe("replayTurn", () => {
  const EventModel = registerHarnessEvent();
  const conversationId = new mongoose.Types.ObjectId();

  beforeEach(async () => {
    await EventModel.collection.deleteMany({streamId: conversationId});
  });

  it("replays the turn's frames up to maxSeq, stops at its end, and skips other turns", async () => {
    const otherTurn = new mongoose.Types.ObjectId().toString();
    const event = (seq: number, type: string, payload: Record<string, unknown>) => ({
      created: new Date(),
      payload,
      seq,
      streamId: conversationId,
      type,
    });
    await EventModel.collection.insertMany([
      event(1, HARNESS_EVENT_TYPES.turnStarted, {turnTaskId: TURN}),
      event(2, HARNESS_EVENT_TYPES.delta, {requestKey: "a", text: "Hel", turnTaskId: TURN}),
      event(3, HARNESS_EVENT_TYPES.delta, {requestKey: "x", text: "other", turnTaskId: otherTurn}),
      event(4, HARNESS_EVENT_TYPES.delta, {requestKey: "a", text: "lo", turnTaskId: TURN}),
      event(5, HARNESS_EVENT_TYPES.turnFinished, {turnTaskId: TURN}),
      event(6, HARNESS_EVENT_TYPES.delta, {requestKey: "a", text: " late", turnTaskId: TURN}),
    ]);

    const whole = await replayTurn({conversationId, isHoldingText: false, turnTaskId: TURN});
    const cut = await replayTurn({
      conversationId,
      isHoldingText: false,
      maxSeq: 2,
      turnTaskId: TURN,
    });

    expect(whole.frames).toEqual([
      {frame: {text: "Hel"}, seq: 2},
      {frame: {text: "lo"}, seq: 4},
    ]);
    expect(whole.seq).toBe(4);
    expect(whole.state.sentText).toBe("Hello");
    expect(cut.frames).toEqual([{frame: {text: "Hel"}, seq: 2}]);
    expect(cut.state.sentText).toBe("Hel");
  });
});
