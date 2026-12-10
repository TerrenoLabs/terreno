import {afterEach, describe, it, spyOn} from "bun:test";
import {ApiError, type ApiErrorData} from "@terreno/syncdb/api";
import {TerrenoProvider} from "@terreno/ui";
import {GlobalToast} from "@terreno/ui/ToastNotifications";
import {assert} from "chai";
import React from "react";
import TestRenderer, {act} from "react-test-renderer";

import {showErrorToast} from "./errorToast";

// The toast container schedules its show with requestAnimationFrame, which bun's test runtime lacks.
if (typeof globalThis.requestAnimationFrame === "undefined") {
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback): number =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame;
}

const apiError = ({
  code,
  hint,
  requestId,
  status,
}: {
  code?: string;
  hint?: string;
  requestId?: string;
  status: number;
}): ApiError =>
  new ApiError({
    data: {code, title: "Not allowed"} as ApiErrorData,
    hint,
    requestId,
    status,
  });

describe("showErrorToast", () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;

  const mountProvider = async (): Promise<void> => {
    await act(async () => {
      renderer = TestRenderer.create(<TerrenoProvider>{null}</TerrenoProvider>);
    });
  };

  const show = async (error: ApiError, isDev: boolean): Promise<string> => {
    await mountProvider();
    await act(async () => {
      showErrorToast(error, {isDev});
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    return JSON.stringify(renderer?.toJSON());
  };

  afterEach(() => {
    renderer?.unmount();
    renderer = undefined;
  });

  it("shows title and `<code> · <requestId>` in production", async () => {
    const tree = await show(
      apiError({code: "permission-denied-owner", hint: "h", requestId: "r1", status: 403}),
      false
    );
    assert.include(tree, "Not allowed");
    assert.include(tree, "permission-denied-owner · r1");
    assert.notInclude(tree, "permission-denied-owner · r1\\nh");
  });

  it("adds the hint on a second line in dev", async () => {
    const tree = await show(
      apiError({code: "permission-denied-owner", hint: "h", requestId: "r1", status: 403}),
      true
    );
    assert.include(tree, "permission-denied-owner · r1\\nh");
  });

  it("falls back to `error` when the error has no code", async () => {
    const tree = await show(apiError({requestId: "r2", status: 500}), false);
    assert.include(tree, "error · r2");
  });

  it("shows no hint line in dev when the body carried none", async () => {
    const tree = await show(apiError({code: "not-found", requestId: "r3", status: 404}), true);
    assert.include(tree, "not-found · r3");
    assert.notInclude(tree, "not-found · r3\\n");
  });

  it("does not throw when the toast fails to render", () => {
    const spy = spyOn(GlobalToast, "show").mockImplementation(() => {
      throw new ReferenceError("requestAnimationFrame is not defined");
    });
    try {
      assert.doesNotThrow(() => showErrorToast(apiError({status: 500}), {isDev: false}));
    } finally {
      spy.mockRestore();
    }
  });
});
