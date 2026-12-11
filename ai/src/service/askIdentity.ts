/**
 * Which ask a frame, an answer or a stored pending ask names: the chat, the durable turn that
 * asked and the tool call. A provider can hand the same call id to a later turn's ask, so the
 * call id alone does not name an ask.
 *
 * `turnTaskId` is a required key whose value may be undefined: every builder states the asking
 * turn, so dropping it is a type error rather than a silent omission. It is undefined only for an
 * ask migrated from the legacy engine, which recorded no turn.
 */
export interface AskIdentity {
  historyId: string;
  toolCallId: string;
  turnTaskId: string | undefined;
}

/**
 * The wire form of an `AskIdentity` inside a chat's frames (`{done}`'s `pendingAsk`,
 * `{askResolved}`, a `{view}`'s `pendingAsk`): the chat is the frame's own `historyId` or stream,
 * and a turn the server does not know is left out rather than sent empty.
 */
export interface AskIdentityFrame {
  toolCallId: string;
  turnTaskId?: string;
}

/** Every ask identity a frame carries is written here, so none drops the asking turn. */
export const askIdentityFrame = ({toolCallId, turnTaskId}: AskIdentity): AskIdentityFrame => ({
  toolCallId,
  ...(turnTaskId ? {turnTaskId} : {}),
});

/** An identity from stored ids, which may be ObjectIds. */
export const askIdentityOf = ({
  historyId,
  toolCallId,
  turnTaskId,
}: {
  historyId: {toString(): string};
  toolCallId: string;
  turnTaskId: {toString(): string} | null | undefined;
}): AskIdentity => ({
  historyId: String(historyId),
  toolCallId,
  turnTaskId: turnTaskId ? String(turnTaskId) : undefined,
});

/**
 * Whether two identities name the same ask: the same call, and the same asking turn whenever
 * both name one (D62). Every server check of an answer or a press against the pending ask uses
 * this, as the client's matching does.
 */
export const isSameAsk = (a: AskIdentityFrame, b: AskIdentityFrame): boolean =>
  a.toolCallId === b.toolCallId &&
  (a.turnTaskId === undefined || b.turnTaskId === undefined || a.turnTaskId === b.turnTaskId);
