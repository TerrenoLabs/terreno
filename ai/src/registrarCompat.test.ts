import {beforeAll, beforeEach, describe, expect, it, spyOn} from "bun:test";
import {readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {generateTokens, type RouteTable, toFetch} from "@terreno/api";
import express from "express";
import supertest from "supertest";

import {createLocalObservabilityBundle} from "./observability/local/localPlugin";
import {LocalReviewBatchStore} from "./observability/local/reviewBatchStore";
import {LocalReviewStore} from "./observability/local/reviewStore";
import {ObservabilityApp, resetObservabilityApp} from "./observability/observabilityApp";
import {addObservabilityDatasetRoutes} from "./observability/routes/datasets";
import {addObservabilityEvaluatorRoutes} from "./observability/routes/evaluators";
import {addObservabilityExperimentRoutes} from "./observability/routes/experiments";
import * as routeAccess from "./observability/routes/observabilityRouteAccess";
import {addObservabilityPromptRoutes} from "./observability/routes/prompts";
import {addObservabilityReviewRoutes} from "./observability/routes/review";
import {addObservabilityReviewBatchRoutes} from "./observability/routes/reviewBatches";
import {addObservabilityStatusRoutes} from "./observability/routes/status";
import {addObservabilityTraceRoutes} from "./observability/routes/traces";
import {ensureTestUsers, terrenoUserModel} from "./tests/helpers";

const ROUTES_DIR = join(__dirname, "observability", "routes");
const CONVERTED_FILES = [
  "datasets",
  "evaluators",
  "experiments",
  "prompts",
  "review",
  "reviewBatches",
  "status",
  "testMultiStage",
  "traces",
];

type Registrar = (
  router: express.Router,
  bundle: ReturnType<typeof createLocalObservabilityBundle>
) => void;

const REGISTRARS: {get: string; name: string; register: Registrar}[] = [
  {
    get: "/ai/observability/status",
    name: "status",
    register: (router) => addObservabilityStatusRoutes(router as unknown as express.Application),
  },
  {
    get: "/ai/observability/prompts",
    name: "prompts",
    register: (router, bundle) =>
      addObservabilityPromptRoutes(router as unknown as express.Application, {
        store: bundle.promptStore,
      }),
  },
  {
    get: "/ai/observability/evaluators",
    name: "evaluators",
    register: (router, bundle) =>
      addObservabilityEvaluatorRoutes(router as unknown as express.Application, {
        store: bundle.evaluatorStore,
      }),
  },
  {
    get: "/ai/observability/review",
    name: "review",
    register: (router) =>
      addObservabilityReviewRoutes(router as unknown as express.Application, {
        store: new LocalReviewStore(),
      }),
  },
  {
    get: "/ai/observability/review/batches",
    name: "reviewBatches",
    register: (router, bundle) =>
      addObservabilityReviewBatchRoutes(router as unknown as express.Application, {
        store: new LocalReviewBatchStore(bundle.promptStore, new LocalReviewStore()),
      }),
  },
  {
    get: "/ai/observability/datasets",
    name: "datasets",
    register: (router, bundle) =>
      addObservabilityDatasetRoutes(router as unknown as express.Application, {
        store: bundle.datasetStore,
      }),
  },
  {
    get: "/ai/observability/experiments",
    name: "experiments",
    register: (router, bundle) =>
      addObservabilityExperimentRoutes(router as unknown as express.Application, {
        runner: bundle.experimentRunner,
      }),
  },
  {
    get: "/ai/observability/traces",
    name: "traces",
    register: (router, bundle) =>
      addObservabilityTraceRoutes(router as unknown as express.Application, {
        store: bundle.traceStore,
      }),
  },
];

describe("observability routes are plain route tables", () => {
  it.each(CONVERTED_FILES)(
    "%s.ts uses defineRoutes and no router verbs or asyncHandler",
    (file) => {
      const source = readFileSync(join(ROUTES_DIR, `${file}.ts`), "utf8");
      expect(source).toContain("defineRoutes");
      expect(source).not.toMatch(/\brouter\.(get|post|put|patch|delete|use)\(/);
      expect(source).not.toContain("asyncHandler");
    }
  );

  it("no non-test file in observability/routes calls asyncHandler", () => {
    const offenders = readdirSync(ROUTES_DIR)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => readFileSync(join(ROUTES_DIR, name), "utf8").includes("asyncHandler"));
    expect(offenders).toEqual([]);
  });

  it.each(CONVERTED_FILES)("%s.ts handlers read ctx, not req/res", (file) => {
    const source = readFileSync(join(ROUTES_DIR, `${file}.ts`), "utf8");
    expect(source).not.toMatch(/handler:\s*(async\s*)?\(\s*\{?\s*(req|res)\b/);
    expect(source).not.toMatch(/\breq\.(user|body|query|params)\b/);
  });
});

describe("observability registrars on a bare express.Router", () => {
  let bundle: ReturnType<typeof createLocalObservabilityBundle>;
  let adminUser: unknown;

  beforeAll(async () => {
    const [admin] = await ensureTestUsers();
    adminUser = admin;
  });

  beforeEach(() => {
    resetObservabilityApp();
    bundle = createLocalObservabilityBundle();
    new ObservabilityApp({plugins: [bundle.plugin]});
  });

  it.each(REGISTRARS)("$name answers 200 for an admin", async ({get, register}) => {
    const router = express.Router();
    register(router, bundle);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as {user: unknown}).user = adminUser;
      next();
    });
    app.use(router);
    const response = await supertest(app).get(get);
    expect(response.status).toBe(200);
  });

  it.each(REGISTRARS)("$name answers 403 for a non-admin", async ({get, register}) => {
    const router = express.Router();
    register(router, bundle);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as {user: unknown}).user = {_id: "64b000000000000000000009", admin: false};
      next();
    });
    app.use(router);
    const response = await supertest(app).get(get);
    expect(response.status).toBe(403);
  });
});

describe("observability route tables over toFetch", () => {
  let bundle: ReturnType<typeof createLocalObservabilityBundle>;
  let adminUser: unknown;

  beforeAll(async () => {
    const [admin] = await ensureTestUsers();
    adminUser = admin;
  });

  beforeEach(() => {
    resetObservabilityApp();
    bundle = createLocalObservabilityBundle();
    new ObservabilityApp({plugins: [bundle.plugin]});
  });

  // Captures the route table a registrar hands to the mount helper.
  const captureTable = (register: Registrar): RouteTable => {
    const captured: RouteTable[] = [];
    const spy = spyOn(routeAccess, "mountObservabilityRoutes").mockImplementation(
      (_router, table) => {
        captured.push(table);
      }
    );
    try {
      register(express.Router(), bundle);
    } finally {
      spy.mockRestore();
    }
    expect(captured).toHaveLength(1);
    return captured[0];
  };

  it.each(REGISTRARS)("$name answers like toExpress through toFetch", async ({get, register}) => {
    const table = captureTable(register);
    expect(table.routes.some((route) => route.method === "GET" && route.path === get)).toBe(true);

    const router = express.Router();
    register(router, bundle);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as {user: unknown}).user = adminUser;
      next();
    });
    app.use(router);
    const expressResponse = await supertest(app).get(get);
    expect(expressResponse.status).toBe(200);

    const fetchHandler = toFetch(table, {rateLimit: false, userModel: terrenoUserModel} as never);
    const {token} = await generateTokens(adminUser);
    const fetchResponse = await fetchHandler(
      new Request(`http://localhost${get}`, {
        headers: {accept: "application/json", authorization: `Bearer ${token}`},
      })
    );
    const fetchText = await fetchResponse.text();
    expect(fetchResponse.status).toBe(expressResponse.status);
    // The fetch pipeline stamps a per-request id; the bare Express app has no request context.
    const {requestId: _requestId, ...fetchBody} = fetchText ? JSON.parse(fetchText) : {};
    expect(fetchBody).toEqual(expressResponse.body);
  });
});
