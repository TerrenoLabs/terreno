import {planFile} from "../entries.js";
import {toCamelPlural} from "../naming.js";
import type {PlanContext, PlanEntry, ResourceField} from "../types.js";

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

const testFile = ({camelName, resource, spec}: PlanContext, plural: string): string => {
  const required = spec.fields.filter((field) => field.required);
  const bodyFields = required.length > 0 ? required : spec.fields.slice(0, 1);
  const first = bodyFields[0];
  const body = bodyFields.map((field) => `${field.name}: ${sampleValue(field)}`).join(", ");
  const router = `${camelName}Router`;
  const path = resource.routePath;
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

  it("rejects a list without a token", async () => {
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

  it("answers the same status through toFetch as through supertest", async () => {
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
      content: testFile(context, plural),
      path: `${backendSrc}/api/${plural}.test.ts`,
      project,
    }),
  ];
};
