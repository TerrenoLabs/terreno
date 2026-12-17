import {beforeEach, describe, expect, it} from "bun:test";
import {isAPIError} from "../errors";
import {
  appForOptions,
  bindOptionsApp,
  clearRawAccessRecords,
  createAppStub,
  createContext,
  createPlainRequest,
  createRawUnavailableResponse,
  getRawAccessRecords,
  nameHook,
  plainRouteRequest,
  RAW_UNAVAILABLE_CODE,
  registerHookOwner,
} from "./context";

const expressLikeRequest = (): Record<string, unknown> => ({
  app: {get: () => undefined, locals: {}},
  body: {name: "x"},
  get: (name: string): string | undefined => (name === "x-test" ? "yes" : undefined),
  headers: {"x-test": "yes"},
  params: {id: "1"},
  query: {},
  res: {},
});

const catchError = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("hook context over REST", () => {
  beforeEach(() => {
    clearRawAccessRecords();
  });

  it("answers ctx.request with undefined and records no raw access for it", () => {
    const ctx = createContext({req: expressLikeRequest()});
    expect(ctx.transport).toBe("rest");
    expect(ctx.request).toBeUndefined();
    expect(getRawAccessRecords()).toEqual([]);
  });

  it("records an Express-only read under the hook name and writes through to the request", () => {
    const req = expressLikeRequest();
    req.session = {id: "s1"};
    const ctx = createContext({req});
    const options = {};
    registerHookOwner(options, "/todos/");
    nameHook({ctx, hook: "preCreate", options});
    expect((ctx as unknown as {session: unknown}).session).toEqual({id: "s1"});
    expect(getRawAccessRecords()).toEqual([{member: "session", source: "todos.preCreate"}]);

    (ctx as unknown as {terrenoScratch: string}).terrenoScratch = "kept";
    expect(req.terrenoScratch).toBe("kept");
    expect(ctx.get("x-test")).toBe("yes");
  });
});

describe("hook context without Express", () => {
  beforeEach(() => {
    clearRawAccessRecords();
  });

  it("throws raw-unavailable for ctx.raw under toFetch and records the read", () => {
    const req = plainRouteRequest({
      input: {headers: {"x-a": "1"}, params: {id: "7"}},
      method: "PATCH",
    });
    const ctx = createContext({req, source: "things.update"});
    expect(ctx.transport).toBe("fetch");
    expect(ctx.method).toBe("PATCH");
    expect(ctx.params).toEqual({id: "7"});
    expect(ctx.get("X-A")).toBe("1");

    const error = catchError(() => ctx.raw);
    expect(isAPIError(error)).toBe(true);
    expect((error as {code?: string}).code).toBe(RAW_UNAVAILABLE_CODE);
    expect(getRawAccessRecords()).toEqual([
      {member: "raw", source: "things.update", unavailable: true},
    ]);
  });

  it("throws for an Express-only member and renames the source through nameHook", () => {
    const ctx = createContext({req: createPlainRequest({body: {a: 1}}), transport: "direct"});
    nameHook({ctx, fallbackOwner: "widgets", hook: "postUpdate", options: {}});
    const error = catchError(() => (ctx as unknown as {cookies: unknown}).cookies);
    expect(error).toBeUndefined();
    const missing = catchError(() => (ctx as unknown as {signedCookies: unknown}).signedCookies);
    expect((missing as {code?: string}).code).toBe(RAW_UNAVAILABLE_CODE);
    expect(getRawAccessRecords()).toEqual([
      {member: "signedCookies", source: "widgets.postUpdate", unavailable: true},
    ]);
    expect(ctx.body).toEqual({a: 1});
    expect(ctx.app.get("anything")).toBeUndefined();
  });

  it("uses the bound app handle and the app stub", () => {
    const options = {};
    const app = createAppStub();
    expect(app.get("x")).toBeUndefined();
    expect(app.locals).toEqual({});
    bindOptionsApp(options, app);
    expect(appForOptions(options)).toBe(app);
    expect(appForOptions({})).toBeUndefined();
  });

  it("throws raw-unavailable when a handler touches the stand-in response", () => {
    const res = createRawUnavailableResponse();
    expect((res as unknown as {then: unknown}).then).toBeUndefined();
    const error = catchError(() => res.status(200));
    expect((error as {code?: string}).code).toBe(RAW_UNAVAILABLE_CODE);
  });
});
