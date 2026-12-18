import {afterAll, beforeAll, describe, expect, it} from "bun:test";
import {freePort, waitUntil} from "@terreno/test";
import mongoose from "mongoose";
import supertest from "supertest";
import {User} from "./models/user";

// Runs the real entry point (src/index.ts -> server.ts) in its own process against the test
// database, so the assertions cover what server.ts actually registers, not a hand-built app.
const BOOT_TIMEOUT_MS = 60_000;

const mongoUriForTestDb = (): string => {
  const {host, port, name} = mongoose.connection;
  return `mongodb://${host}:${port}/${name}`;
};

const waitForHealthy = async (
  baseUrl: string,
  proc: ReturnType<typeof Bun.spawn>
): Promise<void> => {
  await waitUntil(
    async () => {
      if (proc.exitCode !== null) {
        throw new Error(`server exited early with code ${proc.exitCode}`);
      }
      try {
        const res = await fetch(`${baseUrl}/health`);
        return res.status === 200;
      } catch {
        // Not listening yet.
        return false;
      }
    },
    {intervalMs: 250, label: `server healthy at ${baseUrl}`, timeoutMs: BOOT_TIMEOUT_MS}
  );
};

describe("template server.ts registration", () => {
  let proc: ReturnType<typeof Bun.spawn>;
  let baseUrl: string;

  beforeAll(async () => {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        AUTH_PROVIDER: "better-auth",
        AUTH_SIGN_UP: "open",
        BETTER_AUTH_SECRET: "terreno-template-test-better-auth-secret-32",
        BETTER_AUTH_URL: baseUrl,
        MONGO_URI: mongoUriForTestDb(),
        PORT: String(port),
        REFRESH_TOKEN_SECRET: process.env.REFRESH_TOKEN_SECRET || "test-refresh",
        SESSION_SECRET: process.env.SESSION_SECRET || "test-session",
        TOKEN_ISSUER: process.env.TOKEN_ISSUER || "terreno-template.test",
        TOKEN_SECRET: process.env.TOKEN_SECRET || "test-secret",
      },
      stderr: "inherit",
      stdout: "ignore",
    });
    await waitForHealthy(baseUrl, proc);
  }, BOOT_TIMEOUT_MS + 5_000);

  afterAll(async () => {
    proc?.kill();
    await proc?.exited;
  });

  const signUp = async (name: string, admin: boolean): Promise<string> => {
    const res = await supertest(baseUrl)
      .post("/api/auth/sign-up/email")
      .set("content-type", "application/json")
      .send({
        email: `${name}-${crypto.randomUUID()}@example.com`,
        name,
        password: "testpassword123",
      });
    expect(res.status).toBe(200);
    if (admin) {
      await User.collection.updateOne({email: res.body.user.email}, {$set: {admin: true}});
    }
    return res.body.token as string;
  };

  // terreno:example-start
  it("mounts the owner-scoped /todos route", async () => {
    const token = await signUp("todo-owner", false);
    const profile = await supertest(baseUrl)
      .get("/auth/me")
      .set("authorization", `Bearer ${token}`)
      .expect(200);
    expect(profile.body.data.roles).toEqual([]);
    await supertest(baseUrl)
      .post("/todos")
      .set("authorization", `Bearer ${token}`)
      .send({title: "before approval"})
      .expect(405);
    await User.collection.updateOne(
      {email: profile.body.data.email},
      {$set: {roles: ["todoUser"]}}
    );
    const created = await supertest(baseUrl)
      .post("/todos")
      .set("authorization", `Bearer ${token}`)
      .send({title: "from the real server"});
    expect(created.status).toBe(201);
    expect(created.body.data.title).toBe("from the real server");

    const list = await supertest(baseUrl).get("/todos").set("authorization", `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.map((todo: {title: string}) => todo.title)).toEqual([
      "from the real server",
    ]);
  });

  it("lists Todos in the admin config next to Users", async () => {
    const token = await signUp("admin", true);
    const res = await supertest(baseUrl)
      .get("/admin/config")
      .set("authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const models = res.body.models as {displayName: string; name: string; routePath: string}[];
    const todos = models.find((model) => model.displayName === "Todos");
    expect(todos).toBeDefined();
    expect(todos?.name).toBe("Todo");
    expect(todos?.routePath).toContain("/todos");
    expect(models.map((model) => model.displayName)).toContain("Users");
  });

  it("serves the admin Todo CRUD route to an admin", async () => {
    const token = await signUp("admin-crud", true);
    const res = await supertest(baseUrl)
      .get("/admin/todos")
      .set("authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
  // terreno:example-end
  // terreno:minimal-start
  // it("lists Users in the admin config", async () => {
  //   const token = await signUp("admin", true);
  //   const res = await supertest(baseUrl)
  //     .get("/admin/config")
  //     .set("authorization", `Bearer ${token}`);
  //   expect(res.status).toBe(200);
  //   const models = res.body.models as {displayName: string}[];
  //   expect(models.map((model) => model.displayName)).toContain("Users");
  // });
  // terreno:minimal-end
});
