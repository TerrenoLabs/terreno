import {describe, expect, it} from "bun:test";
import mongoose from "mongoose";
import {Todo} from "../models/todo";
import {User} from "../models/user";

const runSeed = async (): Promise<number> => {
  const {host, port, name} = mongoose.connection;
  const proc = Bun.spawn(["bun", "run", "src/scripts/seed.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      BETTER_AUTH_SECRET: "terreno-template-test-better-auth-secret-32",
      BETTER_AUTH_URL: "http://localhost:4000",
      MONGO_URI: `mongodb://${host}:${port}/${name}`,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  return proc.exited;
};

describe("template seed", () => {
  it("creates two todos for test@example.com and is idempotent", async () => {
    expect(await runSeed()).toBe(0);
    expect(await runSeed()).toBe(0);
    const user = await User.findByEmail("test@example.com");
    expect(user).not.toBeNull();
    expect(await Todo.collection.countDocuments({ownerId: user?._id as never})).toBe(2);
  }, 120_000);
});
