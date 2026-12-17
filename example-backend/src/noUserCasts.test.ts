import {describe, expect, it} from "bun:test";
import {readdirSync, readFileSync, statSync} from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve(import.meta.dir);
const USER_CAST = /\b(User|user|req\.user|doc|appUser)\s+as unknown as\b/;

const findUserCasts = (source: string): number[] => {
  const lines = source.split("\n");
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (USER_CAST.test(lines[i])) {
      hits.push(i + 1);
    }
  }
  return hits;
};

const listSourceFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "tests") {
        continue;
      }
      files.push(...listSourceFiles(full));
      continue;
    }
    if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
};

describe("example-backend user casts", () => {
  it("has no `user as unknown as` casts in non-test sources", () => {
    const matches: string[] = [];
    for (const file of listSourceFiles(SRC_DIR)) {
      for (const line of findUserCasts(readFileSync(file, "utf8"))) {
        matches.push(`${path.relative(SRC_DIR, file)}:${line}`);
      }
    }
    expect(matches.length > 0 ? `user casts found:\n${matches.join("\n")}` : "").toBe("");
  });

  it("the matcher catches a cast (the guard can fail)", () => {
    const sample = "const m = User as unknown as TerrenoAuthUserModel;";
    expect(findUserCasts(sample)).toEqual([1]);
  });

  it("the matcher ignores non-user casts", () => {
    expect(findUserCasts("const x = payload as unknown as Foo;")).toEqual([]);
  });
});

const API_DIR = path.join(SRC_DIR, "api");
const HANDLER_CAST = /\b(body|doc)\s+as\s+(?!const\b)/;
const PLAIN_USER_CAST = /\b(user|req\.user|authUser)\s+as\s+(?!const\b)/;
const RAW_ROUTE =
  /\b(router|app)\.(get|post|put|patch|delete|all)\s*\(|\b(router|app)\.(get|post|put|patch|delete|all)\s*$/;

const findMatches = (source: string, pattern: RegExp): number[] => {
  const hits: number[] = [];
  source.split("\n").forEach((line, index) => {
    if (pattern.test(line)) {
      hits.push(index + 1);
    }
  });
  return hits;
};

const scan = (files: string[], pattern: RegExp): string[] => {
  const matches: string[] = [];
  for (const file of files) {
    for (const line of findMatches(readFileSync(file, "utf8"), pattern)) {
      matches.push(`${path.relative(SRC_DIR, file)}:${line}`);
    }
  }
  return matches;
};

const apiFiles = (): string[] => listSourceFiles(API_DIR);

describe("example-backend api handler casts", () => {
  it("has no `body as` or `doc as` casts in api/", () => {
    expect(scan(apiFiles(), HANDLER_CAST)).toEqual([]);
  });

  it("has no `user as` / `req.user as` casts in api/", () => {
    expect(scan(apiFiles(), PLAIN_USER_CAST)).toEqual([]);
  });

  it("registers no raw router/app routes in api/ or webhooksExample.ts", () => {
    expect(scan([...apiFiles(), path.join(SRC_DIR, "webhooksExample.ts")], RAW_ROUTE)).toEqual([]);
  });

  it("webhooksExample.ts does not cast the request body", () => {
    expect(scan([path.join(SRC_DIR, "webhooksExample.ts")], /\bbody\s+as\s+/)).toEqual([]);
  });

  it("the matchers catch planted casts and routes (the guard can fail)", () => {
    expect(findMatches("const x = body as Foo;", HANDLER_CAST)).toEqual([1]);
    expect(findMatches("const t = doc as TodoDocument;", HANDLER_CAST)).toEqual([1]);
    expect(findMatches("const p = (body as Foo).password;", HANDLER_CAST)).toEqual([1]);
    expect(findMatches("const u = req.user as UserDocument;", PLAIN_USER_CAST)).toEqual([1]);
    expect(findMatches('router.post("/x", handler);', RAW_ROUTE)).toEqual([1]);
    expect(findMatches("router.post(", RAW_ROUTE)).toEqual([1]);
  });

  it("the matchers ignore benign code", () => {
    expect(findMatches("const x = payload as Foo;", HANDLER_CAST)).toEqual([]);
    expect(findMatches("const x = {} as const; // body as const", HANDLER_CAST)).toEqual([]);
    expect(findMatches('app.use("/projects", mw);', RAW_ROUTE)).toEqual([]);
  });
});
