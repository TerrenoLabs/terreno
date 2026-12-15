import {describe, expect, it, spyOn} from "bun:test";

import {APIError, logAndCaptureAPIError, logger} from "@terreno/api";
import {APICallError, generateText, RetryError} from "ai";

import {AIService} from "./aiService";
import {
  aiLog,
  chatError,
  clientIdToken,
  fileLogRef,
  logFailureRef,
  logToken,
  modelLogToken,
  publicChatFailure,
  publicDetail,
  safeAction,
  safeHandler,
  trustModelIdsForLogs,
  uploadToStorage,
} from "./safeLog";

/** An id-shaped string that is personal and clinical text. */
const ID_SHAPED_PHI = "jane-doe_dob-1990-01-02_mdd";

/** The `errorName` `logFailureRef` logs for `error`. */
const safeErrorName = (error: unknown): unknown => {
  const warn = spyOn(logger, "warn");
  try {
    logFailureRef({error, level: "warn", message: "probe"});
    return (warn.mock.calls[0]?.[1] as {errorName?: unknown} | undefined)?.errorName;
  } finally {
    warn.mockRestore();
  }
};

describe("safeLog", () => {
  it("names a stored file by a stable reference that holds neither the key nor the filename", () => {
    const key = "uploads/6b17988f1c78fe8e58d0b0d7/1700000000-panic-attacks.pdf";
    const ref = fileLogRef(key);
    expect(ref).toMatch(/^[0-9a-f]{12}$/);
    expect(ref).toBe(fileLogRef(key));
    expect(ref).not.toBe(fileLogRef(`${key}x`));
  });

  it("keeps only the kind of a failure", () => {
    expect(safeErrorName(new TypeError("No such object: uploads/u/name.pdf"))).toBe("TypeError");
    expect(safeErrorName("uploads/u/name.pdf")).toBe("string");
  });

  it("never lets an error name carry text", () => {
    const named = new Error("x");
    named.name = "Patient Jane Doe panic attacks";
    expect(safeErrorName(named)).toBe("Error");
  });

  it("names an APIError by its class, never by a code or title a host chose", () => {
    expect(safeErrorName(new APIError({status: 400, title: "Patient Jane Doe"}))).toBe("APIError");
  });

  it("refuses an error object or a content key in a log context at compile time", () => {
    const error = new Error("Patient Jane Doe");
    // @ts-expect-error An error object is not a log value.
    aiLog.debug("probe", {failure: error});
    // @ts-expect-error `error` names an error, whatever its value.
    aiLog.debug("probe", {error: "TypeError"});
    // @ts-expect-error `prompt` names content.
    aiLog.debug("probe", {prompt: "hi"});
    aiLog.debug("probe", {count: 1, historyId: "h1"});
    expect(true).toBe(true);
  });

  it("refuses a plain string, a computed key and errorName in a log context at compile time", () => {
    const clientText: string = "prompts.Jane Doe";
    const byClientKey: {[key: string]: number} = {[clientText]: 1};
    // @ts-expect-error A plain string can be a client's text; only a logToken or a literal passes.
    aiLog.debug("probe", {fields: clientText});
    // @ts-expect-error A context with computed keys can name a client's field.
    aiLog.debug("probe", byClientKey);
    // @ts-expect-error Only logFailureRef writes an error's kind, from its allowlist.
    aiLog.error("probe", {errorName: logToken("TypeError")});
    // @ts-expect-error logFailureRef's context follows the same rule.
    logFailureRef({context: {modelId: clientText}, error: undefined, level: "debug", message: "x"});
    aiLog.debug("probe", {fieldCount: 1, historyId: logToken(clientText), kind: "fixed"});
    expect(true).toBe(true);
  });

  it("logs an id-shaped token as itself and any other text as a fixed placeholder", () => {
    expect(logToken("6b17988f1c78fe8e58d0b0d7")).toBe("6b17988f1c78fe8e58d0b0d7" as never);
    expect(logToken("call_01-abc.def")).toBe("call_01-abc.def" as never);
    expect(logToken("Jane Doe has bipolar disorder")).toBe("[not-a-token]" as never);
    expect(logToken(undefined)).toBeUndefined();
  });

  it("names an AI SDK error by its class, and a host-set name still as Error", () => {
    const apiCall = new APICallError({
      message: `Provider refused ${ID_SHAPED_PHI}`,
      requestBodyValues: {prompt: ID_SHAPED_PHI},
      url: "https://provider.example/v1/chat",
    });
    expect(safeErrorName(apiCall)).toBe("AI_APICallError");
    expect(
      safeErrorName(new RetryError({errors: [apiCall], message: "x", reason: "maxRetriesExceeded"}))
    ).toBe("AI_RetryError");
    const hostNamed = new Error("x");
    hostNamed.name = "AI_JaneDoeError";
    expect(safeErrorName(hostNamed)).toBe("Error");
  });

  it("passes a client's ObjectId or UUID through and hashes any other client id", () => {
    expect(clientIdToken("6b17988f1c78fe8e58d0b0d7")).toBe("6b17988f1c78fe8e58d0b0d7" as never);
    expect(clientIdToken("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe(
      "0f8fad5b-d9cb-469f-a165-70867728950e" as never
    );
    const hashed = clientIdToken(ID_SHAPED_PHI);
    expect(hashed).toMatch(/^h:[0-9a-f]{12}$/);
    expect(hashed).toBe(clientIdToken(ID_SHAPED_PHI));
    expect(hashed).not.toBe(clientIdToken(`${ID_SHAPED_PHI}x`));
    expect(clientIdToken("Jane Doe has bipolar disorder")).toMatch(/^h:[0-9a-f]{12}$/);
    expect(clientIdToken(undefined)).toBeUndefined();
    aiLog.debug("probe", {streamId: clientIdToken(ID_SHAPED_PHI)});
  });
});

describe("modelLogToken", () => {
  it("names a server-configured model and hashes any other id", () => {
    trustModelIdsForLogs(["server-model-42"]);

    expect(modelLogToken("server-model-42") as string).toBe("server-model-42");
    expect(modelLogToken(ID_SHAPED_PHI) as string).toMatch(/^h:[0-9a-f]{12}$/);
    expect(modelLogToken(undefined)).toBeUndefined();
  });

  it("never trusts a model id only because an AIService was built on it", async () => {
    const failing = {
      doGenerate: async () => {
        throw new Error("provider down");
      },
      modelId: ID_SHAPED_PHI,
      provider: "mock-provider",
      specificationVersion: "v3",
      supportedUrls: {},
    };
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      const service = new AIService({model: failing as never});
      await service.generateJsonValue({prompt: "hi"}).catch(() => undefined);
      const lines = JSON.stringify([...logged.mock.calls, ...warned.mock.calls]);
      expect(lines).not.toContain(ID_SHAPED_PHI);
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("logs a provider's warnings by kind, never their text or an unconfigured model id", async () => {
    expect(typeof (globalThis as {AI_SDK_LOG_WARNINGS?: unknown}).AI_SDK_LOG_WARNINGS).toBe(
      "function"
    );
    const warningModel = {
      doGenerate: async () => ({
        content: [{text: "ok", type: "text"}],
        finishReason: {raw: "stop", unified: "stop"},
        usage: {
          inputTokens: {cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1},
          outputTokens: {reasoning: 0, text: 1, total: 1},
        },
        warnings: [
          {message: `request quoted ${ID_SHAPED_PHI}`, type: "other"},
          {details: ID_SHAPED_PHI, feature: "topK", type: "unsupported"},
        ],
      }),
      modelId: ID_SHAPED_PHI,
      provider: "mock-provider",
      specificationVersion: "v3",
      supportedUrls: {},
    };
    const consoled = spyOn(console, "warn").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      await generateText({model: warningModel as never, prompt: "hi"});
      expect(consoled).not.toHaveBeenCalled();
      expect(warned.mock.calls.map(([message]) => message)).toEqual([
        "AI SDK provider warning",
        "AI SDK provider warning",
      ]);
      expect(warned.mock.calls.map(([, context]) => (context as {kind: string}).kind)).toEqual([
        "other",
        "unsupported",
      ]);
      expect(JSON.stringify(warned.mock.calls)).not.toContain(ID_SHAPED_PHI);
    } finally {
      consoled.mockRestore();
      warned.mockRestore();
    }
  });

  it("hands a route's or an action's failure on with no cause and no text", async () => {
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    try {
      const failing = async (): Promise<never> => {
        throw new Error(`database quoted ${ID_SHAPED_PHI}`);
      };
      const forwarded: unknown[] = [];
      await safeHandler(failing)({} as never, {} as never, (error: unknown) => {
        forwarded.push(error);
      });
      let thrown: unknown;
      try {
        await safeAction(failing)();
      } catch (error: unknown) {
        thrown = error;
      }
      for (const error of [forwarded[0], thrown] as APIError[]) {
        expect([error.cause, error.status, error.detail]).toEqual([
          undefined,
          500,
          "request-failed",
        ]);
      }
      expect(await safeAction(async (value: number) => value + 1)(1)).toBe(2);
      expect(JSON.stringify([logged.mock.calls, forwarded, thrown])).not.toContain(ID_SHAPED_PHI);
    } finally {
      logged.mockRestore();
    }
  });

  it("hands the framework only an APIError's status, its own code and title, a marked detail and fields", () => {
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      // A cause-free APIError whose text quotes content: a host callback's, or one of ours that
      // interpolates a client's value. Neither its detail nor its meta reaches the framework.
      const quoting = publicChatFailure({
        error: chatError({
          code: "probe-code",
          detail: `Patient ${ID_SHAPED_PHI} has no chart`,
          meta: {fields: {chart: "required"}, note: ID_SHAPED_PHI},
          status: 422,
          title: "Probe unprocessable",
        }),
        message: "probe",
      });
      const caused = publicChatFailure({
        error: new APIError({
          cause: new Error(ID_SHAPED_PHI),
          code: `code ${ID_SHAPED_PHI}`,
          detail: `quoted ${ID_SHAPED_PHI}`,
          status: 400,
          title: "Probe bad",
        }),
        message: "probe",
      });
      const coded = chatError({
        detail: publicDetail("probe-failed"),
        status: 409,
        title: "Probe conflict",
      });
      expect([quoting.status, quoting.code, quoting.title, quoting.detail]).toEqual([
        422,
        "probe-code",
        "Probe unprocessable",
        undefined,
      ]);
      expect(quoting.meta).toEqual({errorRef: expect.any(String), fields: {chart: "required"}});
      expect([caused.status, caused.code, caused.detail]).toEqual([400, undefined, undefined]);
      // A marked detail on this package's error passes as is.
      expect(publicChatFailure({error: coded, message: "probe"})).toBe(coded);
      logAndCaptureAPIError(quoting);
      logAndCaptureAPIError(caused);
      const sent = JSON.stringify([
        logged.mock.calls,
        warned.mock.calls,
        [quoting, caused].map((error) => [error.stack, error.detail, error.code, error.meta]),
      ]);
      expect(sent).not.toContain(ID_SHAPED_PHI);
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("keeps an APIError's fields, which can quote a client's value, out of error tracking", () => {
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      const fields = [{message: `"${ID_SHAPED_PHI}.pdf" is not accepted.`, path: "content"}];
      // Public in every other way: a fixed code, a marked detail, no cause.
      const quoting = chatError({
        code: "UNKNOWN_BUTTON",
        meta: {fields},
        status: 400,
        title: "Probe invalid",
      });
      const passed = publicChatFailure({error: quoting, message: "probe"});
      // Rebuilt for another reason (a quoting detail): the fields stay with the client only.
      const rebuilt = publicChatFailure({
        error: new APIError({
          detail: `quoted ${ID_SHAPED_PHI}`,
          meta: {fields},
          status: 400,
          title: "Probe invalid",
        }),
        message: "probe",
      });
      for (const error of [passed, rebuilt]) {
        expect(error.disableExternalErrorTracking).toBe(true);
        expect(error.meta?.fields).toEqual(fields);
        expect(error.status).toBe(400);
      }
      expect(passed.code).toBe("UNKNOWN_BUTTON");
      // Without fields, a public error passes as is and stays tracked.
      const plain = chatError({status: 404, title: "Probe not found"});
      expect(publicChatFailure({error: plain, message: "probe"})).toBe(plain);
      expect(plain.disableExternalErrorTracking).toBeUndefined();
    } finally {
      warned.mockRestore();
    }
  });

  it("rebuilds a host APIError with a registered title, so its name, message, stack and ref never pass (R24 codex R1)", () => {
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      // Public by every field the sanitizer used to check: a registered title and code, no
      // detail, no cause. Its other text is the host's.
      const hostError = new APIError({
        code: "document-not-found",
        meta: {errorRef: `ref ${ID_SHAPED_PHI}`},
        status: 404,
        title: "Document not found",
      });
      // Its message is its title (a getter), so only its name and stack can differ.
      hostError.name = `Chart${ID_SHAPED_PHI}Error`;
      hostError.stack = `Error: Chart of ${ID_SHAPED_PHI} is gone\n    at host.ts:1`;
      // The same with fields, which take the rebuild that kept the error's meta.
      const withFields = new APIError({
        meta: {errorRef: `ref ${ID_SHAPED_PHI}`, fields: {chart: "required"}},
        status: 400,
        title: "Validation failed",
      });

      const failures = [hostError, withFields].map((error) =>
        publicChatFailure({error, message: "probe"})
      );

      expect(failures[0]).not.toBe(hostError);
      expect(failures[1]).not.toBe(withFields);
      expect([failures[0]?.status, failures[0]?.code, failures[0]?.title]).toEqual([
        404,
        "document-not-found",
        "Document not found",
      ]);
      // A registered kind with no fields is still tracked, as before.
      expect(failures[0]?.disableExternalErrorTracking).toBeUndefined();
      expect(failures[1]?.meta?.fields).toEqual({chart: "required"});
      for (const failure of failures) {
        expect(failure?.meta?.errorRef).toEqual(expect.any(String));
        logAndCaptureAPIError(failure as APIError);
      }
      const sent = JSON.stringify([
        logged.mock.calls,
        warned.mock.calls,
        failures.map((error) => [error?.name, error?.message, error?.stack, error?.meta]),
      ]);
      expect(sent).not.toContain(ID_SHAPED_PHI);
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("passes a host APIError's text by provenance, never by its shape (R23 claude R1, R2)", () => {
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      // A host hook's error: a one-word client value in its detail and code, and its title quoting
      // a chat. Each is a fixed code by shape, and none is text this package wrote.
      const hostError = new APIError({
        code: "jsmith",
        detail: "jsmith",
        status: 403,
        title: `Chart of ${ID_SHAPED_PHI} is locked`,
      });
      const failure = publicChatFailure({error: hostError, message: "probe"});
      expect(failure).not.toBe(hostError);
      expect([failure.status, failure.code, failure.detail]).toEqual([403, undefined, undefined]);
      expect(failure.title).toBe("Forbidden");
      expect(failure.meta?.errorRef).toEqual(expect.any(String));
      // Text built at run time is refused where this package builds an error.
      const clientValue: string = "jsmith";
      // @ts-expect-error A title built at run time is not this package's fixed text.
      chatError({status: 400, title: clientValue});
      // @ts-expect-error Nor is a code.
      chatError({code: clientValue, status: 400, title: "Probe"});
      // @ts-expect-error Nor a detail marked public.
      publicDetail(clientValue);
      // The fallback title and detail a failure that is not an APIError answers with are
      // authored text too (N1): a runtime string is refused at every entry point.
      // @ts-expect-error A fallback title built at run time.
      publicChatFailure({error: new Error("x"), message: "probe", title: clientValue});
      // @ts-expect-error A fallback detail built at run time.
      publicChatFailure({detail: clientValue, error: new Error("x"), message: "probe"});
      // @ts-expect-error A route's fallback title built at run time.
      safeHandler(() => undefined, {title: clientValue});
      // @ts-expect-error A route's fallback detail built at run time.
      safeHandler(() => undefined, {detail: clientValue});
      // @ts-expect-error An upload's failure title built at run time.
      void uploadToStorage({title: clientValue, upload: async () => 1});
      const fallback = publicChatFailure({
        detail: "probe-failed",
        error: new Error(ID_SHAPED_PHI),
        message: "probe",
        title: "Probe failed",
      });
      expect([fallback.status, fallback.title, fallback.detail]).toEqual([
        500,
        "Probe failed",
        "probe-failed",
      ]);
      // Code-shaped, and still the host's.
      const coded = publicChatFailure({
        error: new APIError({code: "john_doe", detail: "john_doe", status: 409, title: "Busy"}),
        message: "probe",
      });
      expect([coded.code, coded.detail, coded.title]).toEqual([undefined, undefined, "Conflict"]);
      logAndCaptureAPIError(failure);
      const sent = JSON.stringify([
        logged.mock.calls,
        warned.mock.calls,
        [failure, coded].map((error) => [
          error.stack,
          error.message,
          error.title,
          error.detail,
          error.code,
          error.meta,
        ]),
      ]);
      expect(sent).not.toContain(ID_SHAPED_PHI);
      expect(sent).not.toContain("jsmith");
      expect(sent).not.toContain("john_doe");
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });

  it("hands the framework's log and error tracking a chat failure with no content", () => {
    const logged = spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const warned = spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    try {
      const plain = publicChatFailure({
        error: new Error(`provider quoted ${ID_SHAPED_PHI}`),
        message: "probe",
      });
      const wrapped = publicChatFailure({
        error: chatError({
          cause: new Error(ID_SHAPED_PHI),
          code: "probe-code",
          status: 409,
          title: "Probe conflict",
        }),
        message: "probe",
      });
      const fixed = chatError({status: 404, title: "Probe not found"});
      expect(publicChatFailure({error: fixed, message: "probe"})).toBe(fixed);
      expect([plain.cause, plain.status, plain.title]).toEqual([
        undefined,
        500,
        "The chat request failed",
      ]);
      expect(plain.meta?.errorRef).toEqual(expect.any(String));
      expect([wrapped.cause, wrapped.code, wrapped.status]).toEqual([undefined, "probe-code", 409]);
      expect(wrapped.meta?.errorRef).toEqual(expect.any(String));
      logAndCaptureAPIError(plain);
      logAndCaptureAPIError(wrapped);
      const sent = JSON.stringify([
        logged.mock.calls,
        warned.mock.calls,
        // What error tracking captures: the error itself, its stack, detail and cause.
        [plain, wrapped].map((error) => [error.stack, error.detail, String(error.cause)]),
      ]);
      expect(sent).not.toContain(ID_SHAPED_PHI);
    } finally {
      logged.mockRestore();
      warned.mockRestore();
    }
  });
});
