import {ASK_TOOL_PREFIX} from "./asks";
import {aiLog, logToken} from "./safeLog";

/** What eligibility reads of a tool: an AI SDK tool and a harness tool both have this shape. */
interface ChatToolShape {
  execute?: unknown;
  name: string;
  needsApproval?: unknown;
}

export interface ChatToolEligibilityOptions {
  /** Whether the chat offers asks (any kind): the `ask_` names are then the ask tools'. */
  areAsksOn: boolean;
  /**
   * The engine that runs the chat. The durable engine runs every call on the server, so it offers
   * no tool without `execute` (no `/gpt` client could answer the call) and, with asks off, none
   * whose `needsApproval` is `true` (nothing could approve it). The legacy engine offers both: the
   * client answers a call with no `execute`, and a call that needs approval with asks off is
   * streamed and never run.
   */
  engine: "durable" | "legacy";
}

/**
 * Why a chat does not offer a host, MCP, per-request or conversation tool, or undefined when it
 * does (D78). Durable execution, `GET /gpt/tools` and the legacy engine all decide with this, so
 * a listing shows what its engine offers:
 * - with asks on, a name starting `ask_` belongs to the ask tools, whichever kinds are offered;
 * - on the durable engine, a tool with no `execute`, and with asks off one whose `needsApproval`
 *   is `true` (a predicate rule is offered and decided per call, D23).
 */
export const chatToolRefusal = ({
  areAsksOn,
  engine,
  tool,
}: ChatToolEligibilityOptions & {tool: ChatToolShape}): string | undefined => {
  if (areAsksOn && tool.name.startsWith(ASK_TOOL_PREFIX)) {
    return "uses a name reserved for asks";
  }
  if (engine === "legacy") {
    return undefined;
  }
  if (!tool.execute) {
    return "has no execute, so its call could not be answered through /gpt";
  }
  if (!areAsksOn && tool.needsApproval === true) {
    return "needs approval while asks are off";
  }
  return undefined;
};

/** The tools of `tools` a chat offers; each one left out is logged by name. */
export const eligibleChatTools = <T extends Omit<ChatToolShape, "name">>(
  tools: Record<string, T>,
  options: ChatToolEligibilityOptions
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(tools).filter(([name, tool]) => {
      const refusal = chatToolRefusal({...options, tool: {...tool, name}});
      if (refusal) {
        aiLog.warn(`Dropping a tool that ${refusal}`, {tool: logToken(name)});
      }
      return !refusal;
    })
  );
