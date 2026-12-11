import {describe, expect, it} from "bun:test";
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative} from "node:path";

const SOURCE_ROOT = join(__dirname, "..");

/** An error's text in a log argument: a provider, database or tool error can quote content. */
const ERROR_TEXT =
  /errorMessage\(|errorDetail\(|\.message\b|\.stack\b|String\((?:error|err|caught|failure)|\$\{(?:error|err|caught)\}|\.reason\b/;

/**
 * Log calls that print an error's text on purpose, with why that text cannot be sensitive. Every
 * other failure is logged through `logFailureRef` (D43, D62).
 */
const ALLOWED: ReadonlyArray<{file: string; marker: string}> = [
  // An APIError's title and stack are text this package wrote, and the client gets the same title.
  {file: "routes/gpt.ts", marker: "GPT prompt handler error"},
  // Schema issue messages name the path and the expected type, never the value.
  {file: "service/asks.ts", marker: "returned an invalid confirm input"},
];

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });

/** The text of each `logger.<level>(...)` call in `source`, parentheses balanced. */
const loggerCalls = (source: string): string[] => {
  const calls: string[] = [];
  for (const match of source.matchAll(/logger\.(?:debug|error|info|warn)\(/g)) {
    let depth = 0;
    let end = match.index;
    for (; end < source.length; end++) {
      if (source[end] === "(") {
        depth += 1;
      } else if (source[end] === ")") {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    calls.push(source.slice(match.index, end + 1));
  }
  return calls;
};

describe("log safety", () => {
  it("logs no error's text outside logFailureRef anywhere in the package", () => {
    const offenders = sourceFiles(SOURCE_ROOT).flatMap((path) => {
      const file = relative(SOURCE_ROOT, path);
      return loggerCalls(readFileSync(path, "utf8"))
        .filter((call) => ERROR_TEXT.test(call))
        .filter(
          (call) =>
            !ALLOWED.some((allowed) => allowed.file === file && call.includes(allowed.marker))
        )
        .map((call) => `${file}: ${call.split("\n")[0]}`);
    });

    expect(offenders).toEqual([]);
  });
});
