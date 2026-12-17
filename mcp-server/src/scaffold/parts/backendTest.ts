import {planFile} from "../entries.js";
import {toCamelPlural} from "../naming.js";
import type {PlanContext, PlanEntry, ResourceField, ResourceSpec} from "../types.js";

const SAMPLE_OBJECT_ID = "507f1f77bcf86cd799439011";
const SAMPLE_DATE = "2026-01-01T00:00:00.000Z";

const sampleValue = (field: ResourceField): string => {
  switch (field.type) {
    case "Number":
      return "1";
    case "Boolean":
      return "true";
    case "Date":
      return JSON.stringify(SAMPLE_DATE);
    case "ObjectId":
      return JSON.stringify(SAMPLE_OBJECT_ID);
    case "String":
      return JSON.stringify("sample");
  }
};

const hasPreload = ({backendDir, read}: PlanContext["project"]): boolean => {
  const bunfig = read(`${backendDir}/bunfig.toml`);
  return bunfig !== undefined && /^\s*preload\s*=/m.test(bunfig);
};

const usesBetterAuthOnly = ({read}: PlanContext["project"], backendSrc: string): boolean => {
  const userModel = read(`${backendSrc}/models/user.ts`);
  const betterAuthConfig = read(`${backendSrc}/utils/betterAuthConfig.ts`);
  return betterAuthConfig !== undefined && userModel !== undefined && !/passport/i.test(userModel);
};

interface TestParts {
  body: string;
  first: ResourceSpec["fields"][number];
  path: string;
}

const testParts = ({resource, spec}: PlanContext): TestParts => {
  const required = spec.fields.filter((field) => field.required);
  const bodyFields = required.length > 0 ? required : spec.fields.slice(0, 1);
  return {
    body: bodyFields.map((field) => `${field.name}: ${sampleValue(field)}`).join(", "),
    first: bodyFields[0],
    path: resource.routePath,
  };
};

// The owner, other-user and admin cases; both auth flavors share them.
const ownerCases = ({
  body,
  first,
  path,
}: TestParts): string => `  it("rejects a list without a token", async () => {
    await supertest(app).get("${path}").expect(401);
  });

  it("creates and lists a document for its owner", async () => {
    const created = await supertest(app)
      .post("${path}")
      .set(authed(ownerToken))
      .send({${body}});
    expect(created.status).toBeLessThan(300);
    expect(created.body.data.${first.name}).toEqual(${sampleValue(first)});

    const list = await supertest(app).get("${path}").set(authed(ownerToken)).expect(200);
    expect(list.body.data).toHaveLength(1);
  });

  it("reads and deletes a document for its owner", async () => {
    const created = await supertest(app)
      .post("${path}")
      .set(authed(ownerToken))
      .send({${body}});
    const id = created.body.data._id;
    await supertest(app).get(\`${path}/\${id}\`).set(authed(ownerToken)).expect(200);

    await supertest(app).delete(\`${path}/\${id}\`).set(authed(ownerToken)).expect(204);
    const after = await supertest(app).get("${path}").set(authed(ownerToken)).expect(200);
    expect(after.body.data).toHaveLength(0);
  });

  it("hides one user's documents from another user", async () => {
    const created = await supertest(app)
      .post("${path}")
      .set(authed(ownerToken))
      .send({${body}});
    const id = created.body.data._id;

    const list = await supertest(app).get("${path}").set(authed(otherToken)).expect(200);
    expect(list.body.data).toHaveLength(0);
    await supertest(app).get(\`${path}/\${id}\`).set(authed(otherToken)).expect(403);
  });

  it("lets an admin read another user's document", async () => {
    const created = await supertest(app)
      .post("${path}")
      .set(authed(ownerToken))
      .send({${body}});
    const id = created.body.data._id;

    await supertest(app).get(\`${path}/\${id}\`).set(authed(adminToken)).expect(200);
  });

`;

const passportTestFile = (context: PlanContext, plural: string): string => {
  const {camelName} = context;
  const parts = testParts(context);
  const {path} = parts;
  const router = `${camelName}Router`;
  return `import {beforeAll, beforeEach, describe, expect, it} from "bun:test";
import {generateTokens, TerrenoApp, toFetch} from "@terreno/api";
import supertest from "supertest";
import {User} from "../models/user";
import {${router}} from "./${plural}";

const PASSWORD = "password12345";

describe("${plural}", () => {
  let app: ReturnType<TerrenoApp["build"]>;
  let ownerToken: string;
  let otherToken: string;
  let adminToken: string;

  const createToken = async (email: string, admin: boolean): Promise<string> => {
    const user = await User.register({admin, email, name: email} as never, PASSWORD);
    const {token} = await generateTokens(user as never);
    return token as string;
  };

  beforeAll(() => {
    process.env.TOKEN_SECRET = process.env.TOKEN_SECRET || "test-secret";
    process.env.TOKEN_ISSUER = process.env.TOKEN_ISSUER || "generated-test";
    app = new TerrenoApp({skipListen: true, userModel: User as never}).register(${router}).build();
  });

  beforeEach(async () => {
    await User.collection.deleteMany({});
    ownerToken = await createToken("owner@example.com", false);
    otherToken = await createToken("other@example.com", false);
    adminToken = await createToken("admin@example.com", true); // admin: true
  });

  const authed = (token: string) => ({Authorization: \`Bearer \${token}\`});

${ownerCases(parts)}  it("answers the same status through toFetch as through supertest", async () => {
    const handler = toFetch(${router}, {userModel: User as never} as never);
    const viaSupertest = await supertest(app).get("${path}").set(authed(ownerToken));
    const viaFetch = await handler(
      new Request("http://localhost${path}", {headers: authed(ownerToken)})
    );

    expect(viaFetch.status).toBe(viaSupertest.status);
  });
});
`;
};

const betterAuthTestFile = (context: PlanContext, plural: string): string => {
  const {camelName} = context;
  const parts = testParts(context);
  const {path} = parts;
  const router = `${camelName}Router`;
  return `import {beforeEach, describe, expect, it} from "bun:test";
import {BetterAuthApp, TerrenoApp, toFetch} from "@terreno/api";
import type express from "express";
import supertest from "supertest";
import {User} from "../models/user";
import {buildBetterAuthConfig} from "../utils/betterAuthConfig";
import {${router}} from "./${plural}";

const PASSWORD = "testpassword123";

describe("${plural}", () => {
  let app: express.Application;
  let ownerToken: string;
  let otherToken: string;
  let adminToken: string;

  // The User model has no Passport plugin, so users sign up through Better Auth as in the app.
  const createToken = async (name: string, admin: boolean): Promise<string> => {
    const email = \`\${name}-\${crypto.randomUUID()}@example.com\`;
    const res = await supertest(app)
      .post("/api/auth/sign-up/email")
      .set("content-type", "application/json")
      .send({email, name, password: PASSWORD});
    expect(res.status).toBe(200);
    if (admin) {
      await User.updateOne({email}, {$set: {admin: true}});
    }
    return res.body.token as string;
  };

  beforeEach(async () => {
    const config = buildBetterAuthConfig();
    if (!config) {
      throw new Error("Better Auth must be enabled in the test environment");
    }
    app = new TerrenoApp({
      legacyAuth: false,
      rateLimit: false,
      skipListen: true,
      userModel: User,
    })
      .register(new BetterAuthApp({config, userModel: User}))
      .register(${router})
      .build();
    ownerToken = await createToken("owner", false);
    otherToken = await createToken("other", false);
    adminToken = await createToken("admin", true); // admin: true
  });

  const authed = (token: string) => ({Authorization: \`Bearer \${token}\`});

${ownerCases(parts)}  it("rejects an anonymous list through toFetch as through supertest", async () => {
    const handler = toFetch(${router}, {userModel: User} as never);
    const viaSupertest = await supertest(app).get("${path}");
    const viaFetch = await handler(new Request("http://localhost${path}"));

    expect(viaSupertest.status).toBe(401);
    expect(viaFetch.status).toBe(viaSupertest.status);
  });
});
`;
};

export const plan = (context: PlanContext): PlanEntry[] => {
  if (context.spec.skip?.includes("test")) {
    return [];
  }
  const {backendSrc, project, resource, warnings} = context;
  if (!hasPreload(project)) {
    warnings.push(
      `No test preload in ${project.backendDir}/bunfig.toml; the generated test needs a database. See the terreno-test-setup skill.`
    );
  }
  const plural = toCamelPlural(resource.collection);
  return [
    planFile({
      content: usesBetterAuthOnly(project, context.backendSrc)
        ? betterAuthTestFile(context, plural)
        : passportTestFile(context, plural),
      path: `${backendSrc}/api/${plural}.test.ts`,
      project,
    }),
  ];
};
