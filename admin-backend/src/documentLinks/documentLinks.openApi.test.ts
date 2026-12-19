import {beforeEach, describe, expect, it} from "bun:test";
import {
  AuditApp,
  MemoryStorageAdapter,
  TerrenoApp,
  type UserModel as UserModelType,
} from "@terreno/api";
import {setupDb, UserModel} from "@terreno/api/testing";
import supertest from "supertest";

import {DocumentStorageApp} from "../documentStorageApp";

type Operation = {
  responses: Record<string, {content: {"application/json": {schema: SchemaNode}}}>;
};
interface SchemaNode {
  properties?: Record<string, SchemaNode & {enum?: string[]}>;
  required?: string[];
}

const PRIVATE_FIELDS = [
  "codeDigest",
  "sessionDigest",
  "storageKey",
  "tokenDigest",
  "receivedNames",
  "sharedVersion",
  "sessionExpiresAt",
  "ownerId",
];

describe("document links OpenAPI", () => {
  let paths: Record<string, Record<string, Operation>>;

  beforeEach(async () => {
    await setupDb();
    const app = new TerrenoApp({
      // The spec is read anonymously here; the default now requires a signed-in user.
      openApiAccess: "public",
      skipListen: true,
      userModel: UserModel as unknown as UserModelType,
    })
      .register(new AuditApp())
      .register(
        new DocumentStorageApp({
          access: "authenticated",
          adapter: new MemoryStorageAdapter(),
          sharing: {
            appBaseUrl: "https://app.example.test",
            codeSecret: "test-code-secret",
            sendMail: async (): Promise<void> => undefined,
          },
        })
      )
      .build();
    const server = supertest(app);
    await server.get("/document-links");
    const spec = await server.get("/openapi.json").expect(200);
    paths = spec.body.paths;
  });

  const schemaOf = (operation: Operation): SchemaNode =>
    operation.responses["200"].content["application/json"].schema;

  it("documents the list and read responses as the link view, with status and no internals", () => {
    const read = schemaOf(paths["/document-links/{id}"].get);
    expect(read.properties?.status?.enum).toContain("active");
    expect(read.required).not.toContain("updated");
    for (const field of PRIVATE_FIELDS) {
      expect(read.properties).not.toHaveProperty(field);
    }
    expect(read.properties).toHaveProperty("recipientEmail");
    const listPath =
      Object.keys(paths).find((p) => p.replace(/\/$/, "") === "/document-links") ?? "";
    const list = paths[listPath].get.responses["200"].content["application/json"].schema;
    const data = list.properties?.data as unknown as {items: SchemaNode};
    const item = data.items;
    expect(item.properties).toHaveProperty("status");
    for (const field of PRIVATE_FIELDS) {
      expect(item.properties).not.toHaveProperty(field);
    }
  });

  it("documents the owner actions", () => {
    expect(paths["/document-links/share"]?.post).toBeDefined();
    expect(paths["/document-links/request"]?.post).toBeDefined();
  });
});
