import type {HarnessToolDefinition, HarnessToolDefinitionInput} from "../types/harness";
import {HarnessDefinitionError} from "./definitionError";

/** Provider-safe tool names (the strictest common limit across providers). */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Declare a tool an agent may call. Each call runs as its own child task of the turn;
 * `replay` (default `"never"`) decides whether an interrupted call is re-run or reported
 * to the model as "interrupted, not retried".
 */
export function defineTool<Args, Result>(
  definition: HarnessToolDefinitionInput<Args, Result> &
    Required<Pick<HarnessToolDefinitionInput<Args, Result>, "execute">>
): HarnessToolDefinition<Args, Result> &
  Required<Pick<HarnessToolDefinitionInput<Args, Result>, "execute">>;
export function defineTool<Args, Result>(
  definition: HarnessToolDefinitionInput<Args, Result>
): HarnessToolDefinition<Args, Result>;
export function defineTool<Args, Result>(
  definition: HarnessToolDefinitionInput<Args, Result>
): HarnessToolDefinition<Args, Result> {
  if (!TOOL_NAME_PATTERN.test(definition.name ?? "")) {
    throw new HarnessDefinitionError(
      `defineTool(${definition.name}): name must be 1-64 letters, digits, "_" or "-"`
    );
  }
  if (!definition.description?.trim()) {
    throw new HarnessDefinitionError(`defineTool(${definition.name}): description is required`);
  }
  if (typeof definition.parameters?.safeParse !== "function") {
    throw new HarnessDefinitionError(
      `defineTool(${definition.name}): parameters must be a zod schema`
    );
  }
  if (definition.execute !== undefined && typeof definition.execute !== "function") {
    throw new HarnessDefinitionError(`defineTool(${definition.name}): execute must be a function`);
  }
  if (definition.needsApproval && definition.execute === undefined) {
    throw new HarnessDefinitionError(
      `defineTool(${definition.name}): needsApproval requires execute; a tool without execute already waits for the client`
    );
  }
  if (
    definition.replay !== undefined &&
    definition.replay !== "safe" &&
    definition.replay !== "never"
  ) {
    throw new HarnessDefinitionError(
      `defineTool(${definition.name}): replay must be "safe" or "never"`
    );
  }
  return Object.freeze({
    ...definition,
    kind: "tool" as const,
    replay: definition.replay ?? "never",
  });
}

/** A tool result carrying instructions for the harness; build one with `toolControl`. */
export class ToolControl<Result = unknown> {
  readonly handoff?: string;
  readonly result: Result;

  constructor(result: Result, options: {handoff?: string}) {
    this.result = result;
    this.handoff = options.handoff;
  }
}

/**
 * Return from a tool's `execute` to control the turn. `handoff` ends the turn after the
 * step's tool results, replaces the context with a reset boundary holding the note, and
 * continues in a fresh turn. `result` is still recorded for the model's history.
 */
export const toolControl = <Result>(
  result: Result,
  options: {handoff?: string}
): ToolControl<Result> => new ToolControl(result, options);
