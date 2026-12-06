import {describe, expect, it} from "bun:test";

import {parseEnvFile} from "./envFile";

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines, skipping blanks, comments, and malformed lines", () => {
    const text = ["# comment", "", "PORT=4100", "not a pair", "1BAD=x", "export NAME = app"].join(
      "\n"
    );
    expect(parseEnvFile(text)).toEqual({NAME: "app", PORT: "4100"});
  });

  it("strips quotes, keeps # inside quotes, and drops trailing comments on bare values", () => {
    const text = ['A="x # y"', "B='single'", "C=bare # trailing", 'D="unterminated'].join("\r\n");
    expect(parseEnvFile(text)).toEqual({A: "x # y", B: "single", C: "bare", D: '"unterminated'});
  });

  it("lets later keys win", () => {
    expect(parseEnvFile("PORT=1\nPORT=2")).toEqual({PORT: "2"});
  });
});
