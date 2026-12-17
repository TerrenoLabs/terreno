import {beforeEach, describe, expect, it, type mock} from "bun:test";
import {join} from "node:path";
import * as Sentry from "@sentry/bun";
import mongoose, {model, Schema} from "mongoose";
import {modelRouter} from "../api";
import {APIError, logAndCaptureAPIError} from "../errors";
import {Permissions} from "../permissions";
import {setupDb} from "../tests";
import worker from "./fixtures/portableRoutes.fixture";
import {toFetch} from "./toFetch";

const FORBIDDEN_PACKAGES = [
  "mongoose",
  "mongodb",
  "ioredis",
  "winston",
  "winston-transport",
  "@sentry/bun",
  "@sentry/node",
  "better-auth",
];

const ENTRY = join(__dirname, "fixtures", "portableRoutes.fixture.ts");

const packagesIn = (inputPaths: string[]): string[] => {
  const found = new Set<string>();
  for (const path of inputPaths) {
    const match = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path);
    if (match) {
      found.add(match[1]);
    }
  }
  return [...found];
};

describe("portable fetch core", () => {
  it("bundles a db-free defineRoutes fixture with none of the Node-only packages", async () => {
    const result = await Bun.build({
      entrypoints: [ENTRY],
      metafile: true,
      target: "node",
    });
    expect(result.success).toBe(true);
    const inputs = Object.keys(result.metafile?.inputs ?? {});
    expect(inputs.length).toBeGreaterThan(0);
    const bundled = packagesIn(inputs);
    const leaked = FORBIDDEN_PACKAGES.filter((name) => bundled.includes(name));
    expect(leaked).toEqual([]);
  });

  it("serves the db-free fixture through toFetch", async () => {
    const ok = await worker.fetch(new Request("http://localhost/ping"));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({data: {pong: true}});
    const bad = await worker.fetch(
      new Request("http://localhost/ping/echo", {
        body: JSON.stringify({text: "boom"}),
        headers: {"content-type": "application/json"},
        method: "POST",
      })
    );
    expect(bad.status).toBe(400);
  });
});

interface PortableItem {
  name: string;
}
const itemSchema = new Schema<PortableItem>({
  name: {description: "Name", required: true, type: String},
});
const ItemModel =
  (mongoose.models.PortableItem as mongoose.Model<PortableItem> | undefined) ??
  model<PortableItem>("PortableItem", itemSchema);

describe("Mongo routes after the lazy split", () => {
  beforeEach(async () => {
    await setupDb();
    await ItemModel.deleteMany({});
  });

  it("an app with modelRouter routes loads mongoose on first request and serves them", async () => {
    await ItemModel.create({name: "first"});
    const handler = toFetch(
      modelRouter("/portable-items", ItemModel, {
        allowAnonymous: true,
        permissions: {
          create: [Permissions.IsAny],
          delete: [],
          list: [Permissions.IsAny],
          read: [Permissions.IsAny],
          update: [],
        },
      })
    );
    const res = await handler(new Request("http://localhost/portable-items"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {data: PortableItem[]};
    expect(body.data.map((item) => item.name)).toEqual(["first"]);
  });
});

describe("Sentry capture under Bun/Express", () => {
  const captureExceptionMock = Sentry.captureException as unknown as ReturnType<typeof mock>;

  beforeEach(() => {
    captureExceptionMock.mockClear?.();
  });

  it("records the APIError once as a Sentry exception", () => {
    const err = new APIError({code: "portable-test", status: 500, title: "Portable failure"});
    logAndCaptureAPIError(err);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0][0]).toBe(err);
  });

  it("does not capture when external tracking is disabled", () => {
    logAndCaptureAPIError(
      new APIError({disableExternalErrorTracking: true, status: 404, title: "Not found"})
    );
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});
