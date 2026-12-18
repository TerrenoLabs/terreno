import {DateTime} from "luxon";
import {APIError} from "../errors";

import {assertValidStorageKey} from "./keys";
import {type StorageAdapter, StorageNotFoundError} from "./types";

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
];
