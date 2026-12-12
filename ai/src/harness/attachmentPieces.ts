import {randomUUID} from "node:crypto";
import {DateTime, Duration} from "luxon";
import mongoose from "mongoose";

import type {HarnessFilePart} from "../types/harness";
import {registerHarnessAttachmentPiece} from "./models/harnessAttachmentPiece";

/** The `url` of a kept file whose bytes are in `HarnessAttachmentPiece` pieces under this key. */
const PIECES_URL_PREFIX = "terreno-harness-pieces:";
/** Bytes per piece: well under Mongo's 16 MiB document limit. */
const PIECE_BYTES = 4 * 1024 * 1024;
/** A backstop for pieces whose answer never committed; a turn's end deletes its own. */
const PIECE_TTL = Duration.fromObject({days: 1});

/**
 * Keeps a file's bytes in pieces, each its own document, and returns the part a tool result keeps
 * beside it (`HarnessToolResultPart.attachments`), which names the pieces instead of holding the
 * bytes. So no number of files can push the answer's message past Mongo's document limit. The
 * terminal commit of the turn that answers with it deletes a turn attachment's pieces; a tool's
 * kept file (`storedFile`) stays readable for replays until its TTL, or until the chat is deleted
 * (`dropConversationAttachmentPieces`).
 */
export const keepAttachmentInPieces = async ({
  bytes,
  conversationId,
  filename,
  mediaType,
}: {
  bytes: Uint8Array;
  /** The conversation the file belongs to; only a read for it finds the pieces. */
  conversationId: mongoose.Types.ObjectId | string;
  filename?: string;
  mediaType?: string;
}): Promise<HarnessFilePart> => {
  const fileKey = randomUUID();
  const buffer = Buffer.from(bytes);
  const expiresAt = DateTime.now().plus(PIECE_TTL).toJSDate();
  const pieces = registerHarnessAttachmentPiece();
  // One piece per insert: a batch is one message, which must also stay under the limit. An empty
  // file is one empty piece.
  let index = 0;
  for (let start = 0; start < buffer.length || index === 0; start += PIECE_BYTES) {
    await pieces.create({
      conversationId: new mongoose.Types.ObjectId(String(conversationId)),
      data: buffer.subarray(start, start + PIECE_BYTES),
      expiresAt,
      fileKey,
      index,
    });
    index += 1;
  }
  return {
    ...(filename ? {filename} : {}),
    ...(mediaType ? {mediaType} : {}),
    type: "file",
    url: `${PIECES_URL_PREFIX}${fileKey}`,
  };
};

/** Whether `url` names a file `keepAttachmentInPieces` kept, rather than holding or linking it. */
export const isKeptInPieces = (url: string | undefined): boolean =>
  url?.startsWith(PIECES_URL_PREFIX) === true;

/** How deep `withoutPiecesReferences` looks into a tool's output. */
const SCRUB_DEPTH_LIMIT = 32;

/**
 * A tool's output with every pieces name in it replaced by an empty string. A pieces name is the
 * server's own reference, which only the server writes beside a result; output a tool returned
 * (a host or MCP tool echoing one it saw) is scrubbed when it is recorded, so nothing downstream
 * (frames, the history, the model) can follow or repeat it. Plain objects and arrays are walked;
 * anything else is returned as is.
 */
export const withoutPiecesReferences = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") {
    return isKeptInPieces(value) ? "" : value;
  }
  if (depth >= SCRUB_DEPTH_LIMIT || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => withoutPiecesReferences(item, depth + 1));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withoutPiecesReferences(item, depth + 1)])
  );
};

/** The pieces key a kept part names, if it names one. */
const fileKeyOf = (part: Pick<HarnessFilePart, "url"> | undefined): string | undefined =>
  part?.url?.startsWith(PIECES_URL_PREFIX) ? part.url.slice(PIECES_URL_PREFIX.length) : undefined;

/**
 * The bytes of a part `keepAttachmentInPieces` made for `conversationId`, or undefined for any
 * other part. The pieces name is a bearer reference a tool's output could repeat, so a read is
 * always scoped to the conversation that kept them: another chat's pieces read as missing.
 */
export const loadAttachmentPieces = async ({
  conversationId,
  part,
}: {
  conversationId: mongoose.Types.ObjectId | string;
  part: Pick<HarnessFilePart, "url"> | undefined;
}): Promise<Uint8Array | undefined> => {
  const fileKey = fileKeyOf(part);
  if (!fileKey) {
    return undefined;
  }
  // Hydrated documents, so each piece's bytes are a Buffer of exactly that piece.
  const pieces = await registerHarnessAttachmentPiece()
    .find({conversationId: new mongoose.Types.ObjectId(String(conversationId)), fileKey})
    .sort({index: 1});
  if (pieces.length === 0) {
    return undefined;
  }
  return new Uint8Array(Buffer.concat(pieces.map((piece) => piece.data)));
};

/** Deletes the pieces the kept parts name, in `session` when given. */
export const dropAttachmentPieces = async ({
  parts,
  session,
}: {
  parts: ReadonlyArray<Pick<HarnessFilePart, "url">>;
  session?: mongoose.ClientSession;
}): Promise<void> => {
  const fileKeys = parts.map(fileKeyOf).filter((key): key is string => key !== undefined);
  if (fileKeys.length === 0) {
    return;
  }
  await registerHarnessAttachmentPiece().deleteMany(
    {fileKey: {$in: fileKeys}},
    session ? {session} : {}
  );
};

/** Deletes every piece kept for `conversationId`: a deleted chat keeps no file bytes at rest. */
export const dropConversationAttachmentPieces = async (
  conversationId: mongoose.Types.ObjectId | string
): Promise<void> => {
  await registerHarnessAttachmentPiece().deleteMany({
    conversationId: new mongoose.Types.ObjectId(String(conversationId)),
  });
};
