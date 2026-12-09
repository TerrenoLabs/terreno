import {afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn} from "bun:test";
import {GptHistory} from "@terreno/ai";
import {GPT_HISTORY_MIGRATION_GLOBAL} from "@terreno/ai/migrations/gptHistoryToHarness";
import mongoose from "mongoose";
import {down, id, up} from "../migrations/20261210120000-gpt-history-to-harness";
import {useReplicaSetConnection} from "./tests/harnessTestHelpers";

setDefaultTimeout(30_000);
useReplicaSetConnection("terreno-example-gpt-migration");

const ctx = (dryRun = false): Parameters<typeof up>[0] => ({
  dryRun,
  logger: {debug: () => {}, error: () => {}, info: () => {}, warn: () => {}},
  mongoose,
});

describe("example-backend GptHistory to harness migration file", () => {
  // The migrator registers the harness models when it first runs.
  const Conversations = {
    countDocuments: async (filter: object): Promise<number> =>
      mongoose.models.HarnessConversation?.countDocuments(filter) ?? 0,
    deleteMany: async (filter: object): Promise<unknown> =>
      mongoose.models.HarnessConversation?.deleteMany(filter),
    findOneOrNone: async (filter: object): Promise<{_id: mongoose.Types.ObjectId} | null> =>
      (
        mongoose.models.HarnessConversation as unknown as {
          findOneOrNone: (query: object) => Promise<{_id: mongoose.Types.ObjectId} | null>;
        }
      ).findOneOrNone(filter),
  };

  beforeEach(async () => {
    await Promise.all([GptHistory.collection.deleteMany({}), Conversations.deleteMany({})]);
  });

  afterEach(() => {
    (mongoose.connection.transaction as {mockRestore?: () => void}).mockRestore?.();
  });

  const seed = async (): Promise<string> => {
    const history = await GptHistory.create({
      prompts: [
        {text: "hi", type: "user"},
        {status: "complete", text: "hello", type: "assistant"},
      ],
      userId: new mongoose.Types.ObjectId(),
    } as never);
    return history._id.toString();
  };

  it("has the id the file name says", () => {
    expect(id).toBe("20261210120000-gpt-history-to-harness");
  });

  it("up refuses to run without a database connection", async () => {
    const noDb = {...ctx(), mongoose: {connection: {}} as unknown as typeof mongoose};
    await expect(up(noDb)).rejects.toThrow("No database connection");
  });

  it("up migrates a history and down restores it", async () => {
    await seed();
    await up(ctx());
    expect(await Conversations.countDocuments({})).toBe(1);
    await down(ctx());
    expect(await Conversations.countDocuments({})).toBe(0);
  });

  it("up with dryRun writes nothing", async () => {
    await seed();
    await up(ctx(true));
    expect(await Conversations.countDocuments({})).toBe(0);
  });

  it("down restores the history's prompts and unlinks it", async () => {
    const historyId = await seed();
    await up(ctx());
    expect((await GptHistory.findById(historyId))?.get("conversationId")).toBeInstanceOf(
      mongoose.Types.ObjectId
    );
    await down(ctx());
    const history = await GptHistory.findById(historyId);
    expect(history?.get("conversationId")).toBeUndefined();
    expect(history?.prompts).toHaveLength(2);
  });

  it("up throws when a history fails to migrate, so a rerun retries it", async () => {
    await seed();
    spyOn(mongoose.connection, "transaction").mockRejectedValue(new Error("boom"));
    await expect(up(ctx())).rejects.toThrow("1 GptHistory documents failed to migrate");
  });

  it("down warns about a conversation that has turns on the harness", async () => {
    await seed();
    await up(ctx());
    const warnings: string[] = [];
    const warnCtx = {...ctx(), logger: {...ctx().logger, warn: (m: string) => warnings.push(m)}};
    const conversation = await Conversations.findOneOrNone({});
    await mongoose.models.HarnessMessage.create({
      conversationId: conversation?._id,
      parts: [{text: "later", type: "text"}],
      role: "user",
      seq: 3,
    });
    await down(warnCtx);
    expect(warnings.join(" ")).toContain("left in place");
    expect(String((await GptHistory.findOneOrNone({}))?.get("conversationId"))).toBe(
      String(conversation?._id)
    );
  });

  it("loads with no runtime package import, so a compiled backend without node_modules runs it", async () => {
    const source = await Bun.file(
      new URL("../migrations/20261210120000-gpt-history-to-harness.ts", import.meta.url)
    ).text();
    const runtimeImports = source
      .split("\n")
      .filter((line) => /^import\s/.test(line) && !/^import type\s/.test(line));
    expect(runtimeImports).toEqual([]);
  });

  it("runs on the helpers the running backend registered for @terreno/ai", async () => {
    const key = Symbol.for(GPT_HISTORY_MIGRATION_GLOBAL);
    const store = globalThis as Record<symbol, unknown>;
    const registered = store[key];
    const calls: string[] = [];
    store[key] = {
      migrateGptHistoriesToHarness: async () => {
        calls.push("up");
        return {dryRun: true, failed: 0, migrated: 0};
      },
      revertGptHistoryMigration: async () => {
        calls.push("down");
        return {dryRun: true, kept: 0, reverted: 0};
      },
    };
    try {
      await up(ctx(true));
      await down(ctx(true));
    } finally {
      store[key] = registered;
    }
    expect(calls).toEqual(["up", "down"]);
  });
});
