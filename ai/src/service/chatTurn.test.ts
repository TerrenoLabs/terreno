import {describe, expect, it} from "bun:test";

import {replyImagesOf} from "./chatTurn";

const png = (base64: string): {base64: string; mediaType: string} => ({
  base64,
  mediaType: "image/png",
});
const thought = {google: {thought: true}};

describe("replyImagesOf", () => {
  it("keeps each final image once and leaves drafts and non-images out", () => {
    expect(
      replyImagesOf([
        {file: png("ZHJhZnQ="), providerMetadata: thought},
        {file: png("ZmluYWw=")},
        {file: png("ZmluYWw=")},
        {file: {base64: "dGV4dA==", mediaType: "text/plain"}},
      ])
    ).toEqual([png("ZmluYWw=")]);
  });

  it("keeps the last draft when the reply has no final image", () => {
    expect(
      replyImagesOf([
        {file: png("b25l"), providerMetadata: thought},
        {file: png("dHdv"), providerMetadata: {vertex: {thought: true}}},
      ])
    ).toEqual([png("dHdv")]);
  });

  it("keeps nothing when the model returned no image", () => {
    expect(replyImagesOf([])).toEqual([]);
  });
});
