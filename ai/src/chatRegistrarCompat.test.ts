import {beforeAll, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {apiErrorMiddleware, generateTokens, type RouteTable, toFetch} from "@terreno/api";
import type {LanguageModel} from "ai";
import express from "express";
import {strToU8, zipSync} from "fflate";
import supertest from "supertest";

import {GptSkill} from "./models/gptSkill";
import * as routeAccess from "./observability/routes/observabilityRouteAccess";
import {addAiRequestsExplorerRoutes} from "./routes/aiRequestsExplorer";
import {addFileRoutes} from "./routes/files";
import {addGptRoutes} from "./routes/gpt";
import {addGptActionRoutes} from "./routes/gptActions";
import {addGptDatasetRoutes} from "./routes/gptDatasets";
import {addGptHistoryRoutes} from "./routes/gptHistories";
import {addMcpRoutes} from "./routes/mcp";
import {addProjectRoutes} from "./routes/projects";
import {addSkillRoutes} from "./routes/skills";
import {AIService} from "./service/aiService";
import {createScriptedModel, textStep} from "./tests/chatHarness";
import {ensureTestUsers, terrenoUserModel} from "./tests/helpers";

const AI_DIR = __dirname;
const CONVERTED_FILES = [
  "routes/gpt.ts",
  "routes/gptActions.ts",
  "routes/gptDatasets.ts",
  "routes/gptHistories.ts",
  "routes/files.ts",
  "routes/skills.ts",
  "routes/mcp.ts",
  "routes/projects.ts",
  "routes/aiRequestsExplorer.ts",
  "harness/routes/events.ts",
  "harness/routes/approvals.ts",
  "harness/routes/conversations.ts",
  "harness/routes/tasks.ts",
];

describe("chat, file, skill, MCP, and harness routes are plain route tables", () => {
  it.each(CONVERTED_FILES)("%s uses defineRoutes and no router verbs or asyncHandler", (file) => {
    const source = readFileSync(join(AI_DIR, file), "utf8");
    expect(source).toContain("defineRoutes");
    expect(source).not.toMatch(/\brouter\.(get|post|put|patch|delete)\(/);
    expect(source).not.toContain("asyncHandler");
  });

  it.each(CONVERTED_FILES)("%s handlers read ctx, not req/res", (file) => {
    const source = readFileSync(join(AI_DIR, file), "utf8");
    expect(source).not.toMatch(/handler:\s*(async\s*)?\(\s*\{?\s*(req|res)\b/);
    expect(source).not.toMatch(/\breq\.(user|body|query|params)\b/);
  });

  it("chat streaming uses stream(...) and skill and file uploads use multipart", () => {
    expect(readFileSync(join(AI_DIR, "routes/gpt.ts"), "utf8")).toMatch(/\bstream\(/);
    expect(readFileSync(join(AI_DIR, "routes/skills.ts"), "utf8")).toMatch(/\bmultipart\(/);
    expect(readFileSync(join(AI_DIR, "routes/files.ts"), "utf8")).toMatch(/\bmultipart\(/);
  });

  it("chatTurn takes ctx fields, not req", () => {
    const source = readFileSync(join(AI_DIR, "service/chatTurn.ts"), "utf8");
    expect(source).not.toMatch(/\breq\??:\s*express\.Request/);
    expect(source).not.toMatch(/\breq\.(user|body|query|params|headers)\b/);
  });
});

const makeService = (): AIService =>
  new AIService({
    model: createScriptedModel({steps: [textStep("hello")]}) as unknown as LanguageModel,
  });

const mcpService = {
  getServerStatus: () => [],
  getTools: () => [],
} as never;

type Mount = (router: express.Router) => void;

const REGISTRARS: {
  method: "get" | "post";
  mount: Mount;
  name: string;
  path: string;
  send?: Record<string, unknown>;
}[] = [
  {
    method: "get",
    mount: (router) => addGptRoutes(router, {aiService: makeService()}),
    name: "addGptRoutes",
    path: "/gpt/tools",
  },
  {
    method: "get",
    mount: (router) => addGptHistoryRoutes(router, {chat: {aiService: makeService()}} as never),
    name: "addGptHistoryRoutes",
    path: "/gpt/histories",
  },
  {
    method: "get",
    mount: (router) => addAiRequestsExplorerRoutes(router),
    name: "addAiRequestsExplorerRoutes",
    path: "/aiRequestsExplorer",
  },
  {
    method: "post",
    mount: (router) => addGptActionRoutes(router, {aiService: makeService()}),
    name: "addGptActionRoutes",
    path: "/gpt/actions",
    send: {},
  },
  {
    method: "post",
    mount: (router) =>
      addFileRoutes(router, {fileStorageService: {} as never, gcsBucket: "test-bucket"}),
    name: "addFileRoutes",
    path: "/files/upload",
  },
  {
    method: "post",
    mount: (router) => addProjectRoutes(router),
    name: "addProjectRoutes",
    path: "/gpt/projects/64b000000000000000000001/memories",
    send: {},
  },
  {
    method: "get",
    mount: (router) => addGptDatasetRoutes(router, {}),
    name: "addGptDatasetRoutes",
    path: "/gpt/datasets/64b000000000000000000001",
  },
  {
    method: "post",
    mount: (router) => addSkillRoutes(router),
    name: "addSkillRoutes",
    path: "/gpt/skills/upload",
  },
  {
    method: "get",
    mount: (router) => addMcpRoutes(router, {mcpService}),
    name: "addMcpRoutes",
    path: "/mcp/servers",
  },
];

describe("chat registrars on a bare express.Router", () => {
  let adminUser: unknown;

  beforeAll(async () => {
    const [admin] = await ensureTestUsers();
    adminUser = admin;
  });

  it.each(REGISTRARS)("$name mounts a route that answers with JSON", async (entry) => {
    const router = express.Router();
    entry.mount(router);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as {user: unknown}).user = adminUser;
      next();
    });
    app.use(router);
    app.use(apiErrorMiddleware);
    const agent = supertest(app);
    const response = await (entry.method === "get"
      ? agent.get(entry.path)
      : agent.post(entry.path).send(entry.send ?? {}));
    // A route that was never mounted falls through to Express's HTML 404.
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.status).toBeLessThan(500);
  });

  it("addMcpRoutes answers 200 for an admin and 403 for a non-admin", async () => {
    const mount = (user: unknown): supertest.Agent => {
      const router = express.Router();
      addMcpRoutes(router, {mcpService});
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as {user: unknown}).user = user;
        next();
      });
      app.use(router);
      return supertest(app) as unknown as supertest.Agent;
    };
    expect((await mount(adminUser).get("/mcp/servers")).status).toBe(200);
    expect(
      (await mount({_id: "64b000000000000000000009", admin: false}).get("/mcp/servers")).status
    ).toBe(403);
  });
});

// Captures the route table a registrar hands to the shared mount helper.
const captureTable = (mount: Mount): RouteTable => {
  const captured: RouteTable[] = [];
  const spy = spyOn(routeAccess, "mountObservabilityRoutes").mockImplementation(
    (_router, table) => {
      captured.push(table);
    }
  );
  try {
    mount(express.Router());
  } finally {
    spy.mockRestore();
  }
  expect(captured.length).toBeGreaterThan(0);
  return {routes: captured.flatMap((table) => table.routes)};
};

const frames = (body: string): Record<string, unknown>[] =>
  body
    .split("\n\n")
    .filter((chunk) => chunk.startsWith("data: "))
    .map((chunk) => JSON.parse(chunk.slice("data: ".length)) as Record<string, unknown>)
    .map(({historyId: _historyId, streamId: _streamId, ...rest}) => rest);

describe("chat stream over toFetch", () => {
  let user: unknown;

  beforeAll(async () => {
    const [, notAdmin] = await ensureTestUsers();
    user = notAdmin;
  });

  it("yields the same SSE frames as Express for a mocked-provider chat turn", async () => {
    const mountChat: Mount = (router) => addGptRoutes(router, {aiService: makeService()});
    const body = JSON.stringify({prompt: "Say hello"});

    const router = express.Router();
    mountChat(router);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as {user: unknown}).user = user;
      next();
    });
    app.use(router);
    const expressResponse = await supertest(app)
      .post("/gpt/prompt")
      .set("content-type", "application/json")
      .send(body)
      .buffer(true)
      .parse(((
        res: {on: (e: string, h: (c: Buffer) => void) => void},
        cb: (e: null, b: string) => void
      ) => {
        let text = "";
        res.on("data", (chunk: Buffer) => {
          text += chunk.toString();
        });
        res.on("end", () => cb(null, text));
      }) as never);
    expect(expressResponse.status).toBe(200);
    const expressFrames = frames(expressResponse.body as string);
    expect(expressFrames.some((frame) => frame.done === true)).toBe(true);

    const handler = toFetch(captureTable(mountChat), {
      rateLimit: false,
      userModel: terrenoUserModel,
    } as never);
    const {token} = await generateTokens(user);
    const fetchResponse = await handler(
      new Request("http://localhost/gpt/prompt", {
        body,
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      })
    );
    expect(fetchResponse.status).toBe(200);
    expect(fetchResponse.headers.get("content-type")).toContain("text/event-stream");
    expect(frames(await fetchResponse.text())).toEqual(expressFrames);
  });
});

describe("skill upload over toFetch", () => {
  const SKILL_MD = "---\nname: fetch-skill\ndescription: Uploaded over fetch\n---\n# Steps";
  let user: {_id: unknown};

  beforeAll(async () => {
    const [, notAdmin] = await ensureTestUsers();
    user = notAdmin as unknown as {_id: unknown};
  });

  beforeEach(async () => {
    await GptSkill.deleteMany({});
  });

  it("stores a .md skill uploaded as multipart form data", async () => {
    const handler = toFetch(
      captureTable((router) => addSkillRoutes(router, {fileStorageService: undefined})),
      {rateLimit: false, userModel: terrenoUserModel} as never
    );
    const {token} = await generateTokens(user);
    const form = new FormData();
    form.append("file", new File([SKILL_MD], "SKILL.md", {type: "text/markdown"}));
    const response = await handler(
      new Request("http://localhost/gpt/skills/upload", {
        body: form,
        headers: {accept: "application/json", authorization: `Bearer ${token}`},
        method: "POST",
      })
    );
    expect(response.status).toBe(201);
    const json = (await response.json()) as {data: {_id: string; name: string; scope: string}};
    expect(json.data.name).toBe("fetch-skill");
    expect(json.data.scope).toBe("user");
    const saved = await GptSkill.findById(json.data._id);
    expect(saved?.description).toBe("Uploaded over fetch");
    expect(String(saved?.userId)).toBe(String(user._id));
  });

  it("stores zip package files through the storage service over toFetch", async () => {
    const upload = mock(async (params: {buffer: Buffer; filename: string; keyPrefix: string}) => ({
      filename: params.filename,
      gcsKey: `${params.keyPrefix}/${params.filename}`,
      id: "6710c2a4f1c0de0000000001",
      mimeType: "text/plain",
      size: params.buffer.length,
      url: "https://example.com/x",
    }));
    const handler = toFetch(
      captureTable((router) =>
        addSkillRoutes(router, {
          fileStorageService: {delete: mock(async () => {}), storeObject: upload} as never,
        })
      ),
      {rateLimit: false, userModel: terrenoUserModel} as never
    );
    const {token} = await generateTokens(user);
    const zip = zipSync({"notes.txt": strToU8("hi"), "SKILL.md": strToU8(SKILL_MD)});
    const form = new FormData();
    form.append("file", new File([zip], "skill.zip", {type: "application/zip"}));
    const response = await handler(
      new Request("http://localhost/gpt/skills/upload", {
        body: form,
        headers: {accept: "application/json", authorization: `Bearer ${token}`},
        method: "POST",
      })
    );
    expect(response.status).toBe(201);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("rejects a request with no file with 400", async () => {
    const handler = toFetch(
      captureTable((router) => addSkillRoutes(router)),
      {
        rateLimit: false,
        userModel: terrenoUserModel,
      } as never
    );
    const {token} = await generateTokens(user);
    const response = await handler(
      new Request("http://localhost/gpt/skills/upload", {
        body: new FormData(),
        headers: {accept: "application/json", authorization: `Bearer ${token}`},
        method: "POST",
      })
    );
    expect(response.status).toBe(400);
  });
});
