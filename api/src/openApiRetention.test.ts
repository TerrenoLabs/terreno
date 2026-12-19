import {expect, test} from "bun:test";
import {get, set} from "./vendor/wesleytodd-openapi/lib/layer-schema.js";

test("OpenAPI metadata follows the lifetime of its middleware", async () => {
  const live = (): void => {};
  const schema = {summary: "live"};
  set(live, schema);
  const discarded = Array.from({length: 100}, () => {
    const handler = (): void => {};
    set(handler, {summary: "discarded"});
    return new WeakRef(handler);
  });
  await Bun.sleep(10);
  Bun.gc(true);
  expect(get(live)).toBe(schema);
  expect(discarded.some((ref) => ref.deref() === undefined)).toBe(true);
});
