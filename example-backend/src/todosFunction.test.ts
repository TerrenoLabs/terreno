import {expect, test} from "bun:test";
import mongoose from "mongoose";
import supertest from "supertest";
import {Todo} from "./models/todo";
import {createTestUser} from "./tests/helpers";
import {createTodosFunction} from "./todosFunction";

test("rejects non-local auth origins without HTTPS before connecting", async () => {
  await expect(
    createTodosFunction({authOrigin: "http://auth.example.com", mongoUri: ""})
  ).rejects.toThrow("HTTPS");
});

test("validates each bearer session and limits reads to the owner's Todos", async () => {
  const owner = await createTestUser({email: "owner@example.com"});
  const other = await createTestUser({email: "other@example.com"});
  const own = await Todo.create({ownerId: owner._id, title: "mine"});
  const hidden = await Todo.create({ownerId: other._id, title: "private"});
  const auth = Bun.serve({
    fetch: (request) => {
      const header = request.headers.get("authorization");
      if (new URL(request.url).pathname !== "/auth/me" || header === "Bearer expired") {
        return new Response(null, {status: 401});
      }
      if (header === "Bearer outage") {
        return new Response(null, {status: 500});
      }
      if (header === "Bearer invalid") {
        return new Response("invalid JSON");
      }
      const todo = header === "Bearer owner" ? ["read", "list"] : ["list"];
      return Response.json({data: {id: owner.id, permissions: {todo}}});
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  try {
    const app = await createTodosFunction({
      authOrigin: auth.url.origin,
      mongoUri:
        process.env.TERRENO_TEST_MONGODB_URI?.trim() ??
        `mongodb://127.0.0.1:${mongoose.connection.port}/`,
    });
    const client = supertest(app);
    const list = await client.get("/todos").set("Authorization", "Bearer owner").expect(200);
    expect(list.body.data.map((item: {_id: string}) => item._id)).toEqual([own.id]);
    expect(list.headers["cache-control"]).toBe("private, no-store");
    await client.get(`/todos/${own.id}`).set("Authorization", "Bearer owner").expect(200);
    await client.get(`/todos/${hidden.id}`).set("Authorization", "Bearer owner").expect(403);
    await client.get(`/todos/${own.id}`).set("Authorization", "Bearer list").expect(403);
    await client.post("/todos").expect(405);
    await client.get("/todos").expect(401);
    await client.get("/todos").set("Authorization", "Bearer expired").expect(401);
    await client.get("/todos").set("Authorization", "Bearer outage").expect(503);
    await client.get("/todos").set("Authorization", "Bearer invalid").expect(503);
    await owner.deleteOne();
    await client.get("/todos").set("Authorization", "Bearer owner").expect(403);
  } finally {
    auth.stop(true);
  }
});
