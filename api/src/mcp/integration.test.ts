import {beforeEach, describe, expect, it, spyOn} from "bun:test";
import type express from "express";
import mongoose, {Schema} from "mongoose";

import type {User} from "../auth";
import {APIError} from "../errors";
import {OwnerQueryFilter, Permissions} from "../permissions";
import {createAccess} from "../rbac/access";
import {terrenoStatements} from "../rbac/statements";
import * as executors from "../sync/executors";
import {setupDb} from "../tests";
import {handleCreate, handleDelete, handleList, handleRead, handleUpdate} from "./handlers";
import {
  clearMCPRegistry,
  getMCPRegistry,
  registerMCPModel,
  updateMCPRegistryOptions,
} from "./registry";
import {generateAllTools} from "./toolGenerator";
import type {MCPRegistryEntry, MCPRequest} from "./types";

// Test model
const todoSchema = new Schema({
  completed: {default: false, description: "Whether the todo is completed", type: Boolean},
  dueDate: {description: "When the todo is due", type: Date},
  metadata: {description: "Arbitrary metadata", type: Schema.Types.Mixed},
  ownerId: {description: "Owner of the todo", ref: "MCPOwner", type: Schema.Types.ObjectId},
  title: {description: "Todo title", required: true, type: String},
});

const ownerSchema = new Schema({
  email: {description: "Owner email", type: String},
  tier: {description: "Owner subscription tier", type: String},
});

const getOrCreateModel = (name: string, schema: Schema): mongoose.Model<TestDocFields> => {
  try {
    return mongoose.model<TestDocFields>(name);
  } catch {
    return mongoose.model<TestDocFields>(name, schema);
  }
};

/** Loose document shape shared by the test models. */
interface TestDocFields {
  _id: mongoose.Types.ObjectId;
  [key: string]: unknown;
}

const TodoModel = getOrCreateModel("MCPTodo", todoSchema);
const OwnerModel = getOrCreateModel("MCPOwner", ownerSchema);
const userWriteSchema = new Schema({
  email: {type: String},
  roles: {default: [], type: [String]},
});
const UserWriteModel = getOrCreateModel("MCPUserWrite", userWriteSchema);

interface TestUser {
  _id: mongoose.Types.ObjectId;
  admin: boolean;
  id: string;
}

const makeUser = (admin = false): TestUser => {
  const _id = new mongoose.Types.ObjectId();
  return {_id, admin, id: _id.toString()};
};

/** Test users stand in for UserDocument, which needs a consumer model to construct. */
const asUser = (user: TestUser): User => user as unknown as User;

const adminUser = makeUser(true);
const normalUser = makeUser();
const otherUser = makeUser();

/**
 * Tool results are JSON text. Tests assert on deeply nested response shapes, so the
 * parsed value is deliberately loose rather than modelled per assertion.
 */
// noExplicitAny: parsed tool JSON is asserted at arbitrary depth
// biome-ignore lint/suspicious/noExplicitAny: parsed tool JSON is asserted at arbitrary depth
type ParsedToolResult = Record<string, any>;

const parseResult = (result: {content: Array<{text: string}>}): ParsedToolResult => {
  return JSON.parse(result.content[0].text);
};

const expectStubRequest = ({
  body,
  request,
  user,
}: {
  body: Record<string, unknown>;
  request: MCPRequest | undefined;
  user: TestUser;
}): void => {
  expect(request?.isMCPRequest).toBe(true);
  expect(request?.method).toBe("MCP");
  expect(request?.body).toEqual(body);
  expect(request?.headers).toEqual({});
  expect(request?.query).toEqual({});
  expect(request?.params).toEqual({});
  expect((request?.user as unknown as TestUser | undefined)?.id).toBe(user.id);
};

const createEntry = (): MCPRegistryEntry => ({
  config: {
    maxLimit: 10,
    methods: ["create", "list", "read", "update", "delete"],
  },
  model: TodoModel,
  modelName: "MCPTodo",
  options: {
    permissions: {
      create: [Permissions.IsAuthenticated],
      delete: [Permissions.IsOwner],
      list: [Permissions.IsAuthenticated],
      read: [Permissions.IsAuthenticated],
      update: [Permissions.IsOwner],
    },
    preCreate: (body, req) => ({
      ...(body as Record<string, unknown>),
      ownerId: (req.user as unknown as TestUser | undefined)?._id,
    }),
    queryFields: ["completed", "ownerId", "title"],
    queryFilter: OwnerQueryFilter,
    queryOperators: {completed: ["$ne"], title: ["$in"]},
    sort: "-title",
  },
});

describe("MCP Integration", () => {
  let entry: MCPRegistryEntry;

  beforeEach(async () => {
    await TodoModel.deleteMany({});
    await OwnerModel.deleteMany({});
    await UserWriteModel.deleteMany({});
    clearMCPRegistry();
    entry = createEntry();
  });

  describe("handleCreate", () => {
    it("creates a document with authenticated user", async () => {
      const result = await handleCreate(entry, {title: "Test todo"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data).toBeDefined();
      expect(parsed.data.title).toBe("Test todo");
      expect(parsed.data.completed).toBe(false);
    });

    it("sets ownerId via preCreate", async () => {
      const result = await handleCreate(entry, {title: "Owned todo"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(String(parsed.data.ownerId)).toBe(normalUser.id);
    });

    it("calls executeCreate instead of persisting in the handler", async () => {
      const createSpy = spyOn(executors, "executeCreate");
      const result = await handleCreate(entry, {title: "Via executor"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(parsed.data.title).toBe("Via executor");
      createSpy.mockRestore();
    });

    it("denies create without user", async () => {
      const result = await handleCreate(entry, {title: "Test"});
      const parsed = parseResult(result);

      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain("Permission denied");
    });

    it("rejects create fields outside the RBAC write mask", async () => {
      await setupDb();
      const access = createAccess({
        connection: mongoose.connection,
        defaultRoles: [
          {
            displayName: "Writer",
            name: "mcp-writer",
            permissions: {todo: ["create", "read", "update", "list"]},
          },
        ],
        fieldViews: {
          todo: {
            createView: "deny",
            select: async () => "public",
            views: {
              public: {omit: [], read: "*", write: ["title"]},
            },
          },
        },
        statements: {
          ...terrenoStatements,
          todo: ["create", "read", "update", "delete", "list"],
        },
      });
      await access.roles.seedDefaults();
      const writer = {...normalUser, roles: ["mcp-writer"]};
      const result = await handleCreate(
        {
          ...entry,
          options: {
            ...entry.options,
            access: {resource: "todo"},
            accessControl: access as never,
            preCreate: undefined,
          },
        },
        {completed: true, title: "Secret"},
        asUser(writer)
      );
      const parsed = parseResult(result);
      expect(parsed.error).toContain("Validation failed");
      expect(await TodoModel.countDocuments()).toBe(0);
    });

    it("drops User roles on MCP create when accessControl is set", async () => {
      let seenRoles: unknown;
      const writeEntry: MCPRegistryEntry = {
        config: {methods: ["create"]},
        model: UserWriteModel,
        modelName: "User",
        options: {
          accessControl: {} as never,
          permissions: {
            create: [Permissions.IsAuthenticated],
            delete: [],
            list: [],
            read: [],
            update: [],
          },
          preCreate: (body) => {
            seenRoles = (body as {roles?: string[]}).roles;
            return body;
          },
        },
      };
      const result = await handleCreate(
        writeEntry,
        {email: "mcp-roles@example.com", roles: ["superadmin"]},
        asUser(normalUser)
      );
      const parsed = parseResult(result);
      expect(seenRoles).toEqual(["superadmin"]);
      expect(parsed.data.email).toBe("mcp-roles@example.com");
      expect(parsed.data.roles ?? []).toEqual([]);
      const stored = await UserWriteModel.findOne({email: "mcp-roles@example.com"}).lean();
      expect(stored?.roles ?? []).toEqual([]);
    });

    it("strips REST excludeFromCreate fields before persist", async () => {
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preCreate: undefined,
          validation: {excludeFromCreate: ["ownerId"]},
        },
      };
      const result = await handleCreate(
        writeEntry,
        {ownerId: otherUser._id.toString(), title: "No owner hijack"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("No owner hijack");
      expect(parsed.data.ownerId).toBeUndefined();
    });

    it("does not restore excludeFromCreate fields when preCreate spreads req.body", async () => {
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preCreate: (_body, req: express.Request) => ({...req.body}),
          validation: {excludeFromCreate: ["ownerId"]},
        },
      };
      const result = await handleCreate(
        writeEntry,
        {ownerId: otherUser._id.toString(), title: "Hook spread"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Hook spread");
      expect(parsed.data.ownerId).toBeUndefined();
    });

    it("strips MCP excludeFields from the create persist payload", async () => {
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["ownerId"]},
        options: {...entry.options, preCreate: undefined},
      };
      const result = await handleCreate(
        writeEntry,
        {ownerId: otherUser._id.toString(), title: "No hidden write"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("No hidden write");
      expect(parsed.data.ownerId).toBeUndefined();
      const stored = await TodoModel.findOne({title: "No hidden write"}).lean();
      expect(stored?.ownerId).toBeUndefined();
    });

    it("strips nested excludeFields from the create persist payload", async () => {
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["secret", "metadata.items.token"]},
        options: {...entry.options, preCreate: undefined},
      };
      const result = await handleCreate(
        writeEntry,
        {
          metadata: {
            items: [{name: "one", token: "t1"}],
            nested: {secret: "hidden", visible: "shown"},
            secret: "hidden",
          },
          title: "Nested deny",
        },
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Nested deny");
      const stored = await TodoModel.findOne({title: "Nested deny"}).lean();
      expect(stored?.metadata).toEqual({
        items: [{name: "one"}],
        nested: {visible: "shown"},
      });
    });

    it("strips literal dotted keys that match excludeFields from create", async () => {
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["metadata.nested.token"]},
        options: {...entry.options, preCreate: undefined},
      };
      const result = await handleCreate(
        writeEntry,
        {
          "metadata.nested.token": "stolen",
          title: "Literal dotted key",
        },
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(result.isError).not.toBe(true);
      expect(parsed.data.title).toBe("Literal dotted key");
      const stored = await TodoModel.findOne({title: "Literal dotted key"}).lean();
      expect(stored?.metadata).toBeUndefined();
      expect((stored as Record<string, unknown> | null)?.["metadata.nested.token"]).toBeUndefined();
    });
  });

  describe("handleList", () => {
    beforeEach(async () => {
      await TodoModel.create([
        {completed: false, ownerId: normalUser._id, title: "Todo 1"},
        {completed: true, ownerId: normalUser._id, title: "Todo 2"},
        {completed: false, ownerId: otherUser._id, title: "Todo 3"},
      ]);
    });

    it("lists documents filtered by owner", async () => {
      const result = await handleList(entry, {}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data).toHaveLength(2);
      expect(parsed.total).toBe(2);
    });

    it("returns a structured error when queryFilter throws", async () => {
      const throwingEntry: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          queryFilter: async () => {
            throw new APIError({status: 400, title: "Invalid list filter"});
          },
        },
      };
      const result = await handleList(throwingEntry, {}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toBe("Invalid list filter");
    });

    it("admin can see all via query filter (returns admin's own items)", async () => {
      // OwnerQueryFilter filters by ownerId = user.id, even for admins
      const result = await handleList(entry, {}, asUser(adminUser));
      const parsed = parseResult(result);

      // Admin has no todos
      expect(parsed.data).toHaveLength(0);
    });

    it("enforces maxLimit", async () => {
      // Create more items than maxLimit
      const items = Array.from({length: 15}, (_, i) => ({
        ownerId: normalUser._id,
        title: `Item ${i}`,
      }));
      await TodoModel.create(items);

      const result = await handleList(entry, {limit: 100}, asUser(normalUser));
      const parsed = parseResult(result);

      // maxLimit is 10
      expect(parsed.data.length).toBeLessThanOrEqual(10);
    });

    it("supports pagination", async () => {
      const result = await handleList(entry, {limit: 1, page: 2}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data).toHaveLength(1);
      expect(parsed.page).toBe(2);
    });

    it("rejects invalid pagination and excessive offsets", async () => {
      for (const args of [{page: -3}, {limit: 0}, {page: 1.5}, {limit: 1, page: 1000002}]) {
        expect(parseResult(await handleList(entry, args, asUser(normalUser))).error).toBeDefined();
      }
    });

    it("supports filtering by query fields", async () => {
      const result = await handleList(entry, {completed: true}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data).toHaveLength(1);
      expect(parsed.data[0].title).toBe("Todo 2");
    });

    it("denies list without user", async () => {
      const result = await handleList(entry, {});
      const parsed = parseResult(result);

      expect(parsed.error).toBeDefined();
    });

    describe("query operators", () => {
      it("supports $in on an allowed field", async () => {
        const result = await handleList(
          entry,
          {title: {$in: ["Todo 1", "Todo 2"]}},
          asUser(normalUser)
        );
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(2);
      });

      it("supports $ne on an allowed field", async () => {
        const result = await handleList(entry, {completed: {$ne: true}}, asUser(normalUser));
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(1);
        expect(parsed.data[0].title).toBe("Todo 1");
      });

      it("supports $or across allowed fields", async () => {
        const result = await handleList(
          entry,
          {$or: [{title: "Todo 1"}, {completed: true}]},
          asUser(normalUser)
        );
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(2);
      });

      it("supports or across allowed fields", async () => {
        const result = await handleList(
          entry,
          {or: [{title: "Todo 1"}, {completed: true}]},
          asUser(normalUser)
        );
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(2);
      });

      it("supports and across allowed fields", async () => {
        const result = await handleList(
          entry,
          {and: [{title: "Todo 1"}, {completed: true}]},
          asUser(normalUser)
        );
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(0);
      });

      it("still applies the owner query filter alongside $or", async () => {
        const result = await handleList(entry, {$or: [{title: "Todo 3"}]}, asUser(normalUser));
        const parsed = parseResult(result);

        // Todo 3 belongs to otherUser, so the owner filter excludes it
        expect(parsed.data).toHaveLength(0);
      });

      it("rejects operators that can execute code", async () => {
        const result = await handleList(
          entry,
          {title: {$where: "return true"}},
          asUser(normalUser)
        );
        const parsed = parseResult(result);

        expect(parsed.error).toContain("$where");
      });

      it("rejects a $or branch referencing a field outside queryFields", async () => {
        const result = await handleList(entry, {$or: [{metadata: "leak"}]}, asUser(normalUser));
        const parsed = parseResult(result);

        expect(parsed.error).toContain("metadata");
      });

      it("rejects $and with a non-array value", async () => {
        const result = await handleList(entry, {$and: {title: "Todo 1"}}, asUser(normalUser));
        const parsed = parseResult(result);

        expect(parsed.error).toContain("$and");
      });

      it("ignores filters on fields outside queryFields", async () => {
        const result = await handleList(entry, {metadata: "ignored"}, asUser(normalUser));
        const parsed = parseResult(result);

        expect(parsed.data).toHaveLength(2);
      });
    });
  });

  describe("handleRead", () => {
    it("reads a document by ID", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Read me"});
      const result = await handleRead(entry, {id: doc._id.toString()}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Read me");
    });

    it("returns not found for invalid ID", async () => {
      const fakeId = new mongoose.Types.ObjectId().toString();
      const result = await handleRead(entry, {id: fakeId}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain("not found");
    });

    it("returns not found for a non-ObjectId id without throwing", async () => {
      const result = await handleRead(entry, {id: "not-an-object-id"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toContain("not found");
    });

    it("reads a document by uppercase hex ObjectId", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Upper id"});
      const result = await handleRead(
        entry,
        {id: doc._id.toString().toUpperCase()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Upper id");
    });
  });

  describe("handleUpdate", () => {
    it("updates a document", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Update me"});
      const result = await handleUpdate(
        entry,
        {id: doc._id.toString(), title: "Updated"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Updated");
    });

    it("calls executeUpdate instead of saving in the handler", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Spy update"});
      const updateSpy = spyOn(executors, "executeUpdate");
      const result = await handleUpdate(
        entry,
        {id: doc._id.toString(), title: "Spy updated"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(parsed.data.title).toBe("Spy updated");
      updateSpy.mockRestore();
    });

    it("denies update by non-owner", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Not yours"});
      const result = await handleUpdate(
        entry,
        {id: doc._id.toString(), title: "Hijacked"},
        asUser(otherUser)
      );
      const parsed = parseResult(result);

      expect(parsed.error).toBeDefined();
      expect(parsed.error).toContain("Access to GET on MCPTodo");
      expect(parsed.error).toContain("denied");
    });

    it("admin can update any document", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Admin update"});
      const result = await handleUpdate(
        entry,
        {id: doc._id.toString(), title: "Admin updated"},
        asUser(adminUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Admin updated");
    });

    it("returns not found for a non-ObjectId id without throwing", async () => {
      const result = await handleUpdate(
        entry,
        {id: "not-an-object-id", title: "Nope"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toContain("not found");
    });

    it("strips REST excludeFromUpdate fields before persist", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Keep owner"});
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          validation: {excludeFromUpdate: ["ownerId"]},
        },
      };
      const result = await handleUpdate(
        writeEntry,
        {id: doc._id.toString(), ownerId: otherUser._id.toString(), title: "Still mine"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Still mine");
      expect(String(parsed.data.ownerId)).toBe(normalUser.id);
    });

    it("does not restore excludeFromUpdate fields when preUpdate spreads req.body", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Keep owner"});
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preUpdate: (_body, req: express.Request) => ({...req.body}),
          validation: {excludeFromUpdate: ["ownerId"]},
        },
      };
      const result = await handleUpdate(
        writeEntry,
        {id: doc._id.toString(), ownerId: otherUser._id.toString(), title: "Still mine"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Still mine");
      expect(String(parsed.data.ownerId)).toBe(normalUser.id);
    });

    it("rejects update fields outside the RBAC write mask", async () => {
      await setupDb();
      const access = createAccess({
        connection: mongoose.connection,
        defaultRoles: [
          {
            displayName: "Writer",
            name: "mcp-updater",
            permissions: {todo: ["create", "read", "update", "list"]},
          },
        ],
        fieldViews: {
          todo: {
            select: async () => "public",
            views: {
              public: {omit: [], read: "*", write: ["title"]},
            },
          },
        },
        statements: {
          ...terrenoStatements,
          todo: ["create", "read", "update", "delete", "list"],
        },
      });
      await access.roles.seedDefaults();
      const writer = {...normalUser, roles: ["mcp-updater"]};
      const doc = await TodoModel.create({
        completed: false,
        ownerId: normalUser._id,
        title: "Keep owner",
      });
      const result = await handleUpdate(
        {
          ...entry,
          options: {
            ...entry.options,
            access: {resource: "todo"},
            accessControl: access as never,
          },
        },
        {completed: true, id: doc._id.toString(), title: "Still mine"},
        asUser(writer)
      );
      const parsed = parseResult(result);
      expect(parsed.error).toContain("Validation failed");
      expect((await TodoModel.findById(doc._id))?.completed).toBe(false);
    });

    it("drops User roles on MCP update when accessControl is set", async () => {
      let seenRoles: unknown;
      const doc = await UserWriteModel.create({email: "mcp-roles-update@example.com", roles: []});
      const writeEntry: MCPRegistryEntry = {
        config: {methods: ["update"]},
        model: UserWriteModel,
        modelName: "User",
        options: {
          accessControl: {} as never,
          permissions: {
            create: [],
            delete: [],
            list: [],
            read: [],
            update: [Permissions.IsAuthenticated],
          },
          preUpdate: (body) => {
            seenRoles = (body as {roles?: string[]}).roles;
            return body;
          },
        },
      };
      const result = await handleUpdate(
        writeEntry,
        {email: "mcp-roles-update@example.com", id: doc._id.toString(), roles: ["superadmin"]},
        asUser(normalUser)
      );
      const parsed = parseResult(result);
      expect(seenRoles).toEqual(["superadmin"]);
      expect(parsed.data.email).toBe("mcp-roles-update@example.com");
      expect(parsed.data.roles ?? []).toEqual([]);
      expect((await UserWriteModel.findById(doc._id).lean())?.roles ?? []).toEqual([]);
    });

    it("strips MCP excludeFields from the update persist payload", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Keep owner"});
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["ownerId"]},
      };
      const result = await handleUpdate(
        writeEntry,
        {id: doc._id.toString(), ownerId: otherUser._id.toString(), title: "Still mine"},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Still mine");
      expect(parsed.data.ownerId).toBeUndefined();
      const stored = await TodoModel.findById(doc._id).lean();
      expect(String(stored?.ownerId)).toBe(normalUser.id);
    });

    it("strips nested excludeFields from the update persist payload", async () => {
      const doc = await TodoModel.create({
        metadata: {items: [{name: "one", token: "keep-me"}]},
        ownerId: normalUser._id,
        title: "Nested update",
      });
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["metadata.items.token", "secret"]},
      };
      const result = await handleUpdate(
        writeEntry,
        {
          id: doc._id.toString(),
          metadata: {items: [{name: "one", token: "stolen"}], secret: "nope", visible: "ok"},
          title: "Nested updated",
        },
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Nested updated");
      const stored = await TodoModel.findById(doc._id).lean();
      expect(stored?.metadata).toEqual({items: [{name: "one"}], visible: "ok"});
    });

    it("strips literal dotted keys that match excludeFields from update", async () => {
      const doc = await TodoModel.create({
        ownerId: normalUser._id,
        title: "Keep nested secret",
      });
      const writeEntry: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["metadata.nested.token"]},
      };
      const result = await handleUpdate(
        writeEntry,
        {
          id: doc._id.toString(),
          "metadata.nested.token": "stolen",
          title: "Literal dotted update",
        },
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(result.isError).not.toBe(true);
      expect(parsed.data.title).toBe("Literal dotted update");
      const stored = await TodoModel.findById(doc._id).lean();
      expect(stored?.metadata).toBeUndefined();
      expect((stored as Record<string, unknown> | null)?.["metadata.nested.token"]).toBeUndefined();
    });
  });

  describe("handleDelete", () => {
    it("deletes a document", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Delete me"});
      const result = await handleDelete(entry, {id: doc._id.toString()}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.success).toBe(true);

      // Verify deleted
      const found = await TodoModel.findById(doc._id);
      expect(found).toBeNull();
    });

    it("calls executeDelete instead of persisting in the handler", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Spy delete"});
      const deleteSpy = spyOn(executors, "executeDelete");
      const result = await handleDelete(entry, {id: doc._id.toString()}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(parsed.success).toBe(true);
      deleteSpy.mockRestore();
    });

    it("returns not found for a non-ObjectId id without throwing", async () => {
      const result = await handleDelete(entry, {id: "not-an-object-id"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toContain("not found");
    });

    it("denies delete by non-owner", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Protected"});
      const result = await handleDelete(entry, {id: doc._id.toString()}, asUser(otherUser));
      const parsed = parseResult(result);

      expect(parsed.error).toBeDefined();
    });

    it("populates the document before the object-level permission check", async () => {
      const owner = await OwnerModel.create({email: "owner@example.com", tier: "pro"});
      const doc = await TodoModel.create({ownerId: owner._id, title: "Populated delete"});

      let seenTier: unknown;
      const entryWithPopulate: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          permissions: {
            ...entry.options.permissions,
            // Inspect a populated ref, which only works if handleDelete populated first
            delete: [
              (_method, _user, obj) => {
                if (!obj) {
                  return true;
                }
                seenTier = (obj as {ownerId?: {tier?: string}}).ownerId?.tier;
                return seenTier === "pro";
              },
            ],
          },
          populatePaths: [{path: "ownerId"}],
        },
      };

      const result = await handleDelete(
        entryWithPopulate,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(seenTier).toBe("pro");
      expect(parsed.success).toBe(true);
    });
  });

  describe("anonymous access", () => {
    /** Read-only helpers pass for list/read with no user, so only allowAnonymous gates them. */
    const readOnlyEntry = (allowAnonymous?: boolean): MCPRegistryEntry => ({
      ...entry,
      options: {
        ...entry.options,
        allowAnonymous,
        permissions: {
          ...entry.options.permissions,
          list: [Permissions.IsAuthenticatedOrReadOnly],
          read: [Permissions.IsAuthenticatedOrReadOnly],
        },
        queryFilter: undefined,
      },
    });

    beforeEach(async () => {
      await TodoModel.create({ownerId: normalUser._id, title: "Not for anonymous"});
    });

    it("refuses an anonymous list when allowAnonymous is not set", async () => {
      const parsed = parseResult(await handleList(readOnlyEntry(), {}));

      expect(parsed.error).toContain("authentication required");
    });

    it("refuses an anonymous read when allowAnonymous is not set", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Hidden"});

      const parsed = parseResult(await handleRead(readOnlyEntry(), {id: doc._id.toString()}));

      expect(parsed.error).toContain("authentication required");
    });

    it("allows an anonymous list when the router opts in", async () => {
      const parsed = parseResult(await handleList(readOnlyEntry(true), {}));

      expect(parsed.error).toBeUndefined();
      expect(parsed.data.length).toBeGreaterThan(0);
    });

    it("refuses anonymous writes even when allowAnonymous is set", async () => {
      const anonymousWrites: MCPRegistryEntry = {
        ...readOnlyEntry(true),
        options: {
          ...readOnlyEntry(true).options,
          permissions: {
            ...readOnlyEntry(true).options.permissions,
            create: [Permissions.IsAuthenticatedOrReadOnly],
          },
        },
      };

      const parsed = parseResult(await handleCreate(anonymousWrites, {title: "Anon"}));

      expect(parsed.error).toContain("Access to CREATE on MCPTodo denied");
    });
  });

  describe("populate", () => {
    const entryWithPopulate = (): MCPRegistryEntry => ({
      ...entry,
      options: {...entry.options, populatePaths: [{fields: ["tier"], path: "ownerId"}]},
    });

    it("populates a declared path when requested", async () => {
      const owner = await OwnerModel.create({email: "owner@example.com", tier: "pro"});
      const doc = await TodoModel.create({ownerId: owner._id, title: "Populated"});

      const parsed = parseResult(
        await handleRead(
          entryWithPopulate(),
          {id: doc._id.toString(), populate: "ownerId"},
          asUser(adminUser)
        )
      );

      expect(parsed.data.ownerId.tier).toBe("pro");
      // populatePaths declares fields: ["tier"], so email must not come along
      expect(parsed.data.ownerId.email).toBeUndefined();
    });

    it("rejects a populate path the model router did not declare", async () => {
      const owner = await OwnerModel.create({email: "secret@example.com", tier: "pro"});
      const doc = await TodoModel.create({ownerId: owner._id, title: "Undeclared"});

      const parsed = parseResult(
        await handleRead(
          entryWithPopulate(),
          {id: doc._id.toString(), populate: "metadata"},
          asUser(adminUser)
        )
      );

      expect(parsed.error).toContain("metadata is not a populate-able path");
      expect(parsed.error).toContain("ownerId");
    });

    it("rejects any populate path when the model declares none", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "No paths"});

      const parsed = parseResult(
        await handleRead(entry, {id: doc._id.toString(), populate: "ownerId"}, asUser(normalUser))
      );

      expect(parsed.error).toContain("no populate-able paths");
    });

    it("rejects an undeclared populate path on list", async () => {
      const parsed = parseResult(
        await handleList(entryWithPopulate(), {populate: "metadata"}, asUser(normalUser))
      );

      expect(parsed.error).toContain("not a populate-able path");
    });

    it("falls back to the declared paths when populate is omitted", async () => {
      const owner = await OwnerModel.create({email: "default@example.com", tier: "basic"});
      const doc = await TodoModel.create({ownerId: owner._id, title: "Default populate"});

      const parsed = parseResult(
        await handleRead(entryWithPopulate(), {id: doc._id.toString()}, asUser(adminUser))
      );

      expect(parsed.data.ownerId.tier).toBe("basic");
    });

    it("omits the populate parameter from tools when nothing is populate-able", () => {
      const tools = generateAllTools([entry]);
      const readTool = tools.find((t) => t.name === "mcptodos_read");

      expect(readTool?.inputSchema.properties?.populate).toBeUndefined();
    });

    it("advertises the declared populate paths on tools that support them", () => {
      const tools = generateAllTools([entryWithPopulate()]);
      const readTool = tools.find((t) => t.name === "mcptodos_read");
      const populateParam = readTool?.inputSchema.properties?.populate as
        | {description?: string}
        | undefined;

      expect(populateParam?.description).toContain("ownerId");
    });
  });

  describe("lifecycle hook failures", () => {
    it("reports a preCreate hook that returns null", async () => {
      const blocked: MCPRegistryEntry = {
        ...entry,
        options: {...entry.options, preCreate: () => null},
      };

      const parsed = parseResult(await handleCreate(blocked, {title: "No"}, asUser(normalUser)));

      expect(parsed.error).toContain("Create not allowed");
    });

    it("reports a preCreate hook that throws", async () => {
      const failing: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preCreate: () => {
            throw new Error("boom");
          },
        },
      };

      const parsed = parseResult(await handleCreate(failing, {title: "No"}, asUser(normalUser)));

      expect(parsed.error).toBe("preCreate hook error");
    });

    it("preserves APIError titles thrown from preCreate", async () => {
      const failing: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preCreate: () => {
            throw new APIError({status: 400, title: "Title already taken"});
          },
        },
      };

      const result = await handleCreate(failing, {title: "No"}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toBe("Title already taken");
    });

    it("reports a postCreate hook that throws", async () => {
      const failing: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          postCreate: () => {
            throw new Error("after");
          },
        },
      };

      const parsed = parseResult(await handleCreate(failing, {title: "Yes"}, asUser(normalUser)));

      expect(parsed.error).toBe("postCreate hook error");
    });

    it("reports a preUpdate hook that returns null", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Blocked update"});
      const blocked: MCPRegistryEntry = {
        ...entry,
        options: {...entry.options, preUpdate: () => null},
      };

      const parsed = parseResult(
        await handleUpdate(blocked, {id: doc._id.toString(), title: "No"}, asUser(normalUser))
      );

      expect(parsed.error).toContain("Update not allowed");
    });

    it("reports a postUpdate hook that throws", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Post update"});
      const failing: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          postUpdate: () => {
            throw new Error("late");
          },
        },
      };

      const parsed = parseResult(
        await handleUpdate(failing, {id: doc._id.toString(), title: "Changed"}, asUser(normalUser))
      );

      expect(parsed.error).toBe("postUpdate hook error");
    });

    it("reports a preDelete hook that returns null", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Blocked delete"});
      const blocked: MCPRegistryEntry = {
        ...entry,
        options: {...entry.options, preDelete: () => null},
      };

      const parsed = parseResult(
        await handleDelete(blocked, {id: doc._id.toString()}, asUser(normalUser))
      );

      expect(parsed.error).toContain("Delete not allowed");
    });

    it("reports a postDelete hook that throws", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Post delete"});
      const failing: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          postDelete: () => {
            throw new Error("cascade");
          },
        },
      };

      const parsed = parseResult(
        await handleDelete(failing, {id: doc._id.toString()}, asUser(normalUser))
      );

      expect(parsed.error).toBe("postDelete hook error");
    });

    it("passes the update fields as the MCP request body, without the id", async () => {
      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Body check"});
      let seenBody: unknown;
      const withHook: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          preUpdate: (body, req: express.Request) => {
            seenBody = (req as unknown as MCPRequest).body;
            return body as Record<string, unknown>;
          },
        },
      };

      await handleUpdate(
        withHook,
        {id: doc._id.toString(), title: "Updated body"},
        asUser(normalUser)
      );

      expect(seenBody).toEqual({title: "Updated body"});
    });
  });

  describe("excludeFields", () => {
    it("strips excluded fields from responses", async () => {
      const entryWithExcludes: MCPRegistryEntry = {
        ...entry,
        config: {
          ...entry.config,
          excludeFields: ["ownerId"],
        },
      };

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Stripped"});
      const result = await handleRead(
        entryWithExcludes,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Stripped");
      expect(parsed.data.ownerId).toBeUndefined();
    });

    it("keeps ObjectIds and Dates JSON-serializable while stripping", async () => {
      const entryWithExcludes: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["ownerId"]},
      };

      const doc = await TodoModel.create({
        dueDate: new Date("2026-01-02T03:04:05.000Z"),
        ownerId: normalUser._id,
        title: "Serialization",
      });
      const result = await handleRead(
        entryWithExcludes,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data._id).toBe(doc._id.toString());
      expect(parsed.data.dueDate).toBe("2026-01-02T03:04:05.000Z");
    });

    it("strips a bare field name nested inside an object", async () => {
      const entryWithExcludes: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["secret"]},
      };

      const doc = await TodoModel.create({
        metadata: {nested: {secret: "hidden", visible: "shown"}, secret: "hidden"},
        ownerId: normalUser._id,
        title: "Nested",
      });
      const result = await handleRead(
        entryWithExcludes,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.metadata.secret).toBeUndefined();
      expect(parsed.data.metadata.nested.secret).toBeUndefined();
      expect(parsed.data.metadata.nested.visible).toBe("shown");
    });

    it("strips a dot path through an array of subdocuments", async () => {
      const entryWithExcludes: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["metadata.items.token"]},
      };

      const doc = await TodoModel.create({
        metadata: {
          items: [
            {name: "one", token: "t1"},
            {name: "two", token: "t2"},
          ],
        },
        ownerId: normalUser._id,
        title: "Array paths",
      });
      const result = await handleRead(
        entryWithExcludes,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.metadata.items).toHaveLength(2);
      for (const item of parsed.data.metadata.items) {
        expect(item.token).toBeUndefined();
        expect(item.name).toBeDefined();
      }
    });

    it("strips excluded fields from every item in a list response", async () => {
      const entryWithExcludes: MCPRegistryEntry = {
        ...entry,
        config: {...entry.config, excludeFields: ["ownerId"]},
      };

      await TodoModel.create([
        {ownerId: normalUser._id, title: "List 1"},
        {ownerId: normalUser._id, title: "List 2"},
      ]);
      const result = await handleList(entryWithExcludes, {}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.data).toHaveLength(2);
      for (const item of parsed.data) {
        expect(item.ownerId).toBeUndefined();
      }
    });
  });

  describe("lifecycle hook request", () => {
    it("passes an Express-shaped stub request to every lifecycle hook", async () => {
      const seen: Partial<Record<string, MCPRequest>> = {};
      const capture = (name: string, req: express.Request): void => {
        seen[name] = req as unknown as MCPRequest;
      };
      const entryWithHooks: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          postCreate: (_data, req: express.Request) => {
            capture("postCreate", req);
          },
          postDelete: (req: express.Request) => {
            capture("postDelete", req);
          },
          postUpdate: (_doc, _body, req: express.Request) => {
            capture("postUpdate", req);
          },
          preCreate: (body, req: express.Request) => {
            capture("preCreate", req);
            return {
              ...(body as Record<string, unknown>),
              ownerId: normalUser._id,
            };
          },
          preDelete: (doc, req: express.Request) => {
            capture("preDelete", req);
            return doc;
          },
          preUpdate: (body, req: express.Request) => {
            capture("preUpdate", req);
            return body;
          },
        },
      };

      await handleCreate(entryWithHooks, {title: "Hooked"}, asUser(normalUser));
      expectStubRequest({
        body: {title: "Hooked"},
        request: seen.preCreate,
        user: normalUser,
      });
      expectStubRequest({
        body: {title: "Hooked"},
        request: seen.postCreate,
        user: normalUser,
      });

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Update hook"});
      await handleUpdate(
        entryWithHooks,
        {id: doc._id.toString(), title: "Updated"},
        asUser(normalUser)
      );
      expectStubRequest({
        body: {title: "Updated"},
        request: seen.preUpdate,
        user: normalUser,
      });
      expectStubRequest({
        body: {title: "Updated"},
        request: seen.postUpdate,
        user: normalUser,
      });

      const toDelete = await TodoModel.create({ownerId: normalUser._id, title: "Delete hook"});
      const deleteArgs = {id: toDelete._id.toString()};
      await handleDelete(entryWithHooks, deleteArgs, asUser(normalUser));
      expectStubRequest({
        body: deleteArgs,
        request: seen.preDelete,
        user: normalUser,
      });
      expectStubRequest({
        body: deleteArgs,
        request: seen.postDelete,
        user: normalUser,
      });
    });
  });

  describe("mcpResponseHandler", () => {
    it("uses custom response handler", async () => {
      const entryWithHandler: MCPRegistryEntry = {
        ...entry,
        config: {
          ...entry.config,
          mcpResponseHandler: async (value, method) => {
            if (Array.isArray(value)) {
              return value.map((v: {title?: string}) => ({method, summary: v.title ?? null}));
            }
            return {method, summary: (value as {title?: string}).title ?? null};
          },
        },
      };

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Custom"});
      const result = await handleRead(
        entryWithHandler,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.summary).toBe("Custom");
      expect(parsed.data.method).toBe("read");
    });

    it("passes a stub Express-shaped request to REST responseHandler", async () => {
      let seenRequest: MCPRequest | undefined;
      const entryWithHandler: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          responseHandler: async (value, method, req) => {
            seenRequest = req as unknown as MCPRequest;
            return {method, title: (value as {title?: string}).title ?? null};
          },
        },
      };

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Stubbed"});
      const result = await handleRead(
        entryWithHandler,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(parsed.data.title).toBe("Stubbed");
      expectStubRequest({
        body: {},
        request: seenRequest,
        user: normalUser,
      });
    });

    it("returns a structured error when responseHandler throws", async () => {
      const entryWithHandler: MCPRegistryEntry = {
        ...entry,
        options: {
          ...entry.options,
          responseHandler: async () => {
            throw new Error("serializer exploded");
          },
        },
      };

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Boom"});
      const result = await handleRead(
        entryWithHandler,
        {id: doc._id.toString()},
        asUser(normalUser)
      );
      const parsed = parseResult(result);

      expect(result.isError).toBe(true);
      expect(parsed.error).toContain("Response handler failed");
      expect(parsed.error).toContain("serializer exploded");
    });
  });

  describe("registry and tool generation", () => {
    it("registerMCPModel adds to registry", () => {
      registerMCPModel(TodoModel, {methods: ["list"]}, entry.options);
      const tools = generateAllTools([entry]);

      expect(tools.length).toBeGreaterThan(0);
    });

    it("updateMCPRegistryOptions replaces permissions used by handlers", async () => {
      registerMCPModel(TodoModel, entry.config, entry.options);
      updateMCPRegistryOptions("MCPTodo", {
        ...entry.options,
        permissions: {
          ...entry.options.permissions,
          delete: [],
        },
      });

      const doc = await TodoModel.create({ownerId: normalUser._id, title: "Locked"});
      const registered = getMCPRegistry()[0];
      expect(registered).toBeDefined();
      const result = await handleDelete(registered, {id: doc._id.toString()}, asUser(normalUser));
      const parsed = parseResult(result);

      expect(parsed.error).toContain("Access to DELETE on MCPTodo denied");
      expect(await TodoModel.findById(doc._id)).toBeTruthy();
    });

    it("updateMCPRegistryOptions no-ops for an unknown model", () => {
      registerMCPModel(TodoModel, {methods: ["list"]}, entry.options);
      const original = getMCPRegistry()[0]?.options;
      updateMCPRegistryOptions("MissingModel", {
        ...entry.options,
        permissions: {...entry.options.permissions, delete: []},
      });
      expect(getMCPRegistry()[0]?.options).toBe(original);
    });

    it("generates correct tool names", () => {
      const tools = generateAllTools([entry]);
      const names = tools.map((t) => t.name);

      expect(names).toContain("mcptodos_create");
      expect(names).toContain("mcptodos_list");
      expect(names).toContain("mcptodos_read");
      expect(names).toContain("mcptodos_update");
      expect(names).toContain("mcptodos_delete");
    });

    it("advertises filter operators and and/or on the list tool", () => {
      const tools = generateAllTools([entry]);
      const listTool = tools.find((t) => t.name === "mcptodos_list");

      expect(listTool?.inputSchema.properties?.and).toBeDefined();
      expect(listTool?.inputSchema.properties?.or).toBeDefined();
      expect(listTool?.inputSchema.properties?.$and).toBeUndefined();
      expect(listTool?.inputSchema.properties?.$or).toBeUndefined();
      expect(listTool?.description).toContain("$in");
    });
  });
});
