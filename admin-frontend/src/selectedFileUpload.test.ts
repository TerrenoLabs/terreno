import {describe, expect, it} from "bun:test";

import {appendSelectedFile, isOverSizeLimit, uploadSizeLimitText} from "./selectedFileUpload";

const MB = 1024 * 1024;

const recordingForm = (): {append: (...args: unknown[]) => void; parts: unknown[][]} => {
  const parts: unknown[][] = [];
  return {
    append: (...args: unknown[]): void => {
      parts.push(args);
    },
    parts,
  };
};

describe("uploadSizeLimitText", () => {
  it("shows whole megabytes without a decimal", () => {
    expect(uploadSizeLimitText(25 * MB)).toBe("Up to 25 MB per file");
  });

  it("shows one decimal for a partial megabyte limit", () => {
    expect(uploadSizeLimitText(1.5 * MB)).toBe("Up to 1.5 MB per file");
  });
});

describe("isOverSizeLimit", () => {
  const file = {mimeType: "application/pdf", name: "a.pdf", size: 2 * MB, uri: "data:,"};

  it("is true only when a reported size is over a positive limit", () => {
    expect(isOverSizeLimit({file, maxFileSize: MB})).toBe(true);
    expect(isOverSizeLimit({file, maxFileSize: 2 * MB})).toBe(false);
  });

  it("leaves the decision to the server when the size or limit is unknown", () => {
    const {size: _size, ...unsized} = file;
    expect(isOverSizeLimit({file: unsized, maxFileSize: MB})).toBe(false);
    expect(isOverSizeLimit({file, maxFileSize: null})).toBe(false);
    expect(isOverSizeLimit({file, maxFileSize: 0})).toBe(false);
    expect(isOverSizeLimit({file})).toBe(false);
  });
});

describe("appendSelectedFile", () => {
  it("reads a web data: URL into a named Blob part", async () => {
    const form = new FormData();
    await appendSelectedFile({
      file: {
        mimeType: "application/pdf",
        name: "form.pdf",
        uri: `data:application/pdf;base64,${Buffer.from("%PDF").toString("base64")}`,
      },
      form,
      platformOS: "web",
    });
    const part = form.get("file") as File;
    expect(part.name).toBe("form.pdf");
    expect(part.type).toBe("application/pdf");
    expect(await part.text()).toBe("%PDF");
  });

  it("passes a native file as a uri part with its declared type", async () => {
    const form = recordingForm();
    await appendSelectedFile({
      file: {mimeType: "image/jpeg", name: "photo.jpg", uri: "file:///cache/photo.jpg"},
      form,
      platformOS: "android",
    });
    expect(form.parts).toEqual([
      ["file", {name: "photo.jpg", type: "image/jpeg", uri: "file:///cache/photo.jpg"}],
    ]);
  });
});
