import {DateTime} from "luxon";
import {APIError} from "../errors";

import {assertValidStorageKey} from "./keys";
import {type StorageAdapter, StorageExistsError, StorageNotFoundError} from "./types";

export interface StorageAdapterContractCase {
  name: string;
  run: (adapter: StorageAdapter) => Promise<void>;
}

const check = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new APIError({status: 500, title: `Storage contract failed: ${message}`});
  }
};

const collect = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
};

const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

/** Keys every adapter must refuse before touching its backend. */
const UNSAFE_KEYS = [
  "",
  "../x",
  "a/../b",
  "a/..",
  "/etc/passwd",
  "a\\..\\b",
  "C:\\x",
  "a\u0000b",
  "a//b",
  "a/./b",
  "./a",
  "a\nb",
  "a\u001fb",
  "x".repeat(1025),
];

const invalidKeyMessage = (): string => {
  let message = "";
  try {
    assertValidStorageKey("../x");
  } catch (error) {
    message = (error as Error).message;
  }
  return message;
};

/** A stream may fail synchronously or by emitting an error; both count as a refusal. */
const streamRejection = async (open: () => NodeJS.ReadableStream): Promise<unknown> => {
  try {
    return await rejection(collect(open()));
  } catch (error) {
    return error;
  }
};

/**
 * Checks every StorageAdapter implementation must pass. They throw on failure and import no
 * test runner, so each adapter's suite can run them under its own harness. Each case expects
 * an empty adapter.
 */
export const storageAdapterContractCases = (): StorageAdapterContractCase[] => [
  {
    name: "put then get returns the bytes",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("hi"), contentType: "text/plain", key: "a/b.txt"});
      check((await adapter.get({key: "a/b.txt"})).toString() === "hi", "get returns stored bytes");
    },
  },
  {
    name: "head returns size, content type and an ISO updated time, or null when missing",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("hi"), contentType: "text/plain", key: "a/b.txt"});
      const head = await adapter.head({key: "a/b.txt"});
      check(head?.key === "a/b.txt", "head key");
      check(head?.size === 2, "head size");
      check(head?.contentType === "text/plain", "head content type");
      const updated = head?.updated ?? "";
      check(DateTime.fromISO(updated).isValid, "head updated is ISO");
      check((await adapter.head({key: "missing"})) === null, "head of a missing key is null");
    },
  },
  {
    name: "get of a missing key rejects StorageNotFoundError",
    run: async (adapter) => {
      const error = await rejection(adapter.get({key: "missing"}));
      check(error instanceof StorageNotFoundError, "get rejects StorageNotFoundError");
    },
  },
  {
    name: "createReadStream of a missing key emits StorageNotFoundError",
    run: async (adapter) => {
      const error = await rejection(collect(adapter.createReadStream({key: "missing"})));
      check(error instanceof StorageNotFoundError, "stream emits StorageNotFoundError");
    },
  },
  {
    name: "createReadStream returns the stored bytes",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("hi"), key: "a/b.txt"});
      const body = await collect(adapter.createReadStream({key: "a/b.txt"}));
      check(body.toString() === "hi", "stream bytes");
    },
  },
  {
    name: "second put to a key wins",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("one"), key: "k"});
      await adapter.put({body: Buffer.from("two"), key: "k"});
      check((await adapter.get({key: "k"})).toString() === "two", "second body wins");
    },
  },
  {
    name: "delete removes the object and tolerates a missing key",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("hi"), key: "k"});
      await adapter.delete({key: "k"});
      check((await adapter.head({key: "k"})) === null, "deleted object is gone");
      await adapter.delete({key: "k"});
    },
  },
  {
    name: "list honors prefix and delimiter",
    run: async (adapter) => {
      for (const key of ["a/b.txt", "a/c/d.txt", "e.txt"]) {
        await adapter.put({body: Buffer.from("x"), key});
      }
      const shallow = await adapter.list({delimiter: "/", prefix: "a/"});
      check(
        shallow.objects.map((o) => o.key).join(",") === "a/b.txt",
        "shallow list returns direct objects"
      );
      check(shallow.prefixes.join(",") === "a/c/", "shallow list returns child prefixes");
      const all = await adapter.list({});
      check(
        all.objects
          .map((o) => o.key)
          .sort()
          .join(",") === "a/b.txt,a/c/d.txt,e.txt",
        "list with no arguments returns every object"
      );
      check(all.prefixes.length === 0, "list with no delimiter has no prefixes");
    },
  },
  {
    name: "deleting a folder marker removes the folder from the listing",
    run: async (adapter) => {
      await adapter.put({body: Buffer.alloc(0), key: "a/empty/"});
      await adapter.delete({key: "a/empty/"});
      const result = await adapter.list({delimiter: "/", prefix: "a/"});
      check(!result.prefixes.includes("a/empty/"), "deleted folder marker is gone");
    },
  },
  {
    name: "a folder marker lists as a prefix, not an object",
    run: async (adapter) => {
      await adapter.put({body: Buffer.alloc(0), key: "a/empty/"});
      const result = await adapter.list({delimiter: "/", prefix: "a/"});
      check(result.prefixes.includes("a/empty/"), "folder marker is a prefix");
      check(!result.objects.some((o) => o.key === "a/empty/"), "folder marker is not an object");
    },
  },
  {
    name: "getSignedUrl and objectUrl return non-empty strings",
    run: async (adapter) => {
      const signed = await adapter.getSignedUrl({
        action: "read",
        expiresInSeconds: 60,
        key: "a/b.txt",
      });
      check(typeof signed === "string" && signed.length > 0, "signed url is non-empty");
      const objectUrl = adapter.objectUrl({key: "a/b.txt"});
      check(objectUrl.length > 0 && objectUrl.includes("a/b.txt"), "object url holds the key");
    },
  },
  {
    name: "put rejects an unsafe key",
    run: async (adapter) => {
      const error = await rejection(adapter.put({body: Buffer.from("x"), key: "a/../b"}));
      check(error instanceof Error, "unsafe key is rejected");
      let expected: unknown;
      try {
        assertValidStorageKey("a/../b");
      } catch (caught) {
        expected = caught;
      }
      check(
        (error as Error).message === (expected as Error).message,
        "unsafe key error matches assertValidStorageKey"
      );
    },
  },
  {
    name: "every key-taking method refuses each unsafe key with the assertValidStorageKey error",
    run: async (adapter) => {
      const expected = invalidKeyMessage();
      for (const key of UNSAFE_KEYS) {
        const label = JSON.stringify(key.slice(0, 20));
        const attempts: Array<[string, () => Promise<unknown>]> = [
          ["put", () => rejection(adapter.put({body: Buffer.from("x"), key}))],
          ["get", () => rejection(adapter.get({key}))],
          ["head", () => rejection(adapter.head({key}))],
          ["delete", () => rejection(adapter.delete({key}))],
          [
            "getSignedUrl read",
            () => rejection(adapter.getSignedUrl({action: "read", expiresInSeconds: 60, key})),
          ],
          [
            "getSignedUrl write",
            () => rejection(adapter.getSignedUrl({action: "write", expiresInSeconds: 60, key})),
          ],
          ["createReadStream", () => streamRejection(() => adapter.createReadStream({key}))],
        ];
        const putCreateOnly = adapter.putCreateOnly?.bind(adapter);
        if (putCreateOnly) {
          attempts.push([
            "putCreateOnly",
            () => rejection(putCreateOnly({body: Buffer.from("x"), key})),
          ]);
        }
        for (const [method, attempt] of attempts) {
          const error = await attempt();
          check(error instanceof Error, `${method} refuses ${label}`);
          check(
            (error as Error).message === expected,
            `${method} refuses ${label} with the assertValidStorageKey error`
          );
        }
      }
      check((await adapter.list({})).objects.length === 0, "no unsafe key stored anything");
    },
  },
  {
    name: "list with a traversal prefix finds nothing",
    run: async (adapter) => {
      await adapter.put({body: Buffer.from("x"), key: "a/b.txt"});
      for (const prefix of ["../", "../a/", "/a/", "a/../"]) {
        const result = await adapter.list({delimiter: "/", prefix});
        check(result.objects.length === 0, `list ${prefix} has no objects`);
        check(result.prefixes.length === 0, `list ${prefix} has no prefixes`);
      }
    },
  },
  {
    name: "encoded and lookalike keys are stored literally, never decoded",
    run: async (adapter) => {
      const keys = ["%2e%2e%2fx.txt", "a/%2e%2e/x.txt", "\uff0e\uff0e/x.txt", "\u2025/x.txt"];
      for (const [index, key] of keys.entries()) {
        await adapter.put({body: Buffer.from(`body-${index}`), key});
      }
      for (const [index, key] of keys.entries()) {
        check((await adapter.get({key})).toString() === `body-${index}`, `get ${key} round-trips`);
        check((await adapter.head({key}))?.key === key, `head ${key} keeps the literal key`);
      }
      const listed = (await adapter.list({})).objects.map((object) => object.key).sort();
      check(listed.join("|") === [...keys].sort().join("|"), "list holds exactly the literal keys");
    },
  },
  {
    name: "parallel create-only writes to one key have exactly one winner",
    run: async (adapter) => {
      const putCreateOnly = adapter.putCreateOnly?.bind(adapter);
      if (!putCreateOnly) {
        return;
      }
      const bodies = ["one", "two", "three", "four"];
      const results = await Promise.allSettled(
        bodies.map((body) => putCreateOnly({body: Buffer.from(body), key: "race.txt"}))
      );
      const winners = results.flatMap((result, index) =>
        result.status === "fulfilled" ? [bodies[index]] : []
      );
      check(winners.length === 1, "exactly one create-only write wins");
      const losers = results.filter((result) => result.status === "rejected");
      check(
        losers.every(
          (result) => (result as PromiseRejectedResult).reason instanceof StorageExistsError
        ),
        "every losing create-only write rejects StorageExistsError"
      );
      check(
        (await adapter.get({key: "race.txt"})).toString() === winners[0],
        "the stored bytes are the winner's"
      );
    },
  },
];
