import {describe, expect, it} from "bun:test";
import {readdirSync, readFileSync, statSync} from "node:fs";
import {join, relative} from "node:path";

const SOURCE_ROOT = join(__dirname, "..");

/** An error's text in a log argument: a provider, database or tool error can quote content. */
const ERROR_TEXT =
  /errorMessage\(|errorDetail\(|\.message\b|\.stack\b|String\([^)]*\b(?:error|err|caught|failure)\b|\$\{(?:error|err|caught)\}|\.reason\b/;

/** A caught error as a log value: a logger serializes an Error's message and stack. */
const CAUGHT_ERROR = /[{,:]\s*(?:error|err|caught|failure|e)\s*(?=[,})])/;

/** A metadata key that carries a model's or a user's content. */
const CONTENT_KEY =
  /(?:[{,]\s*)(?:prompt|response|system|systemPrompt|messages|content|text|input|output)\s*(?=[:,}])/;

/** A call whose result is an opaque ref or a fixed kind, never the error's text. */
const SAFE_CALL = /^\s*(?:logFailureRef|safeErrorName|fileLogRef)\(/;

/** String literals blanked, template interpolations kept, so a key or name in text never counts. */
const codeOnly = (source: string): string =>
  source
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, (literal) =>
      [...literal.matchAll(/\$\{([^}]*)\}/g)].map((match) => `\${${match[1]}}`).join(" ")
    );

/**
 * The names a file binds to an error's text or to the error itself (`const errorMessage =
 * error.message`, `const errMsg = String(part.error)`), so a log of the alias counts as a log
 * of the text.
 */
const errorAliases = (source: string): Set<string> => {
  const aliases = new Set<string>();
  for (const match of source.matchAll(/\b(?:const|let|var)\s+(\w+)(?:\s*:[^=]+)?\s*=([^;]+);/g)) {
    const [, name, value] = match;
    if (SAFE_CALL.test(value)) {
      continue;
    }
    if (ERROR_TEXT.test(value) || /\b(?:error|err|caught|failure)\b|\.error\b/.test(value)) {
      aliases.add(name);
    }
  }
  return aliases;
};

/** Why a log call is unsafe, or undefined when it prints no error text or content. */
const unsafeReason = (call: string, aliases: Set<string>): string | undefined => {
  const code = codeOnly(call);
  if (ERROR_TEXT.test(code)) {
    return "error text";
  }
  if (CAUGHT_ERROR.test(code)) {
    return "caught error";
  }
  if (CONTENT_KEY.test(code)) {
    return "content field";
  }
  const alias = [...aliases].find((name) =>
    new RegExp(`(?:[{,:]|\\$\\{)\\s*${name}\\s*(?=[,})])`).test(code)
  );
  return alias ? `error alias ${alias}` : undefined;
};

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
  it("logs no error's text or content outside logFailureRef anywhere in the package", () => {
    const offenders = sourceFiles(SOURCE_ROOT).flatMap((path) => {
      const file = relative(SOURCE_ROOT, path);
      const source = readFileSync(path, "utf8");
      const aliases = errorAliases(source);
      return loggerCalls(source)
        .filter(
          (call) =>
            !ALLOWED.some((allowed) => allowed.file === file && call.includes(allowed.marker))
        )
        .flatMap((call) => {
          const reason = unsafeReason(call, aliases);
          return reason ? [`${file} (${reason}): ${call.split("\n")[0]}`] : [];
        });
    });

    expect(offenders).toEqual([]);
  });

  it("catches an aliased error, a caught error and a content field in a log call", () => {
    const source = [
      "const errorMessage = error instanceof Error ? error.message : String(error);",
      'logger.error("Turn failed", {error: errorMessage});',
      'logger.error("Rating failed", {error, traceId});',
      'logger.error("Structured failed", {prompt: params.prompt, requestType});',
      'logger.warn("Fine", {errorRef, historyId: "prompt: x"});',
    ].join("\n");
    const aliases = errorAliases(source);

    expect(loggerCalls(source).map((call) => unsafeReason(call, aliases))).toEqual([
      "error alias errorMessage",
      "caught error",
      "content field",
      undefined,
    ]);
  });
});
