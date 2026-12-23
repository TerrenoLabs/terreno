/**
 * Cursor pagination for modelRouter list routes.
 *
 * A cursor names only the last row's `_id`. It never carries that row's sort value, because a
 * router may sort by a field its responses hide; the server reads the value from the anchor
 * document under the caller's own filter instead.
 */
import mongoose from "mongoose";

import {BadRequestError} from "./errors";

const LIST_CURSOR_VERSION = 1;

/** One-field sort direction: 1 ascending, -1 descending. */
export type CursorSortDirection = 1 | -1;

/** The single sort field a cursor walk orders by, before the `_id` tie-break. */
export interface CursorSort {
  direction: CursorSortDirection;
  field: string;
}

const invalidCursor = (detail: string): BadRequestError =>
  new BadRequestError({
    code: "invalid-cursor",
    detail,
    source: {parameter: "after"},
    title: "Invalid cursor",
  });

/** Encodes a cursor naming the row the next page starts after. */
export const encodeListCursor = ({id}: {id: string}): string =>
  Buffer.from(JSON.stringify({id, v: LIST_CURSOR_VERSION})).toString("base64url");

/** Decodes an `after` cursor; throws 400 `invalid-cursor` for anything but `{v: 1, id}`. */
export const decodeListCursor = (text: string): {id: string} => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor("The cursor is not base64url-encoded JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidCursor("The cursor is not an object.");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "id" || keys[1] !== "v") {
    throw invalidCursor("The cursor must hold exactly the keys v and id.");
  }
  if (record.v !== LIST_CURSOR_VERSION) {
    throw invalidCursor(`Unknown cursor version: ${String(record.v)}.`);
  }
  if (typeof record.id !== "string" || record.id.length === 0) {
    throw invalidCursor("The cursor id must be a non-empty string.");
  }
  return {id: record.id};
};

const SORT_DIRECTIONS: Record<string, CursorSortDirection> = {
  "-1": -1,
  "1": 1,
  asc: 1,
  ascending: 1,
  desc: -1,
  descending: -1,
};

const cursorSortUnsupported = (detail: string): BadRequestError =>
  new BadRequestError({
    code: "cursor-sort-unsupported",
    detail,
    source: {parameter: "sort"},
    title: "Sort not supported with cursor pagination",
  });

/**
 * The one sort field of a cursor walk, from a Mongoose-style sort (space-separated string or
 * object). No sort means `_id` ascending. Throws 400 `cursor-sort-unsupported` for more than one
 * field.
 */
export const parseCursorSort = (sort: unknown): CursorSort => {
  if (sort === undefined || sort === null || sort === "") {
    return {direction: 1, field: "_id"};
  }
  if (typeof sort === "string") {
    const tokens = sort.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) {
      return {direction: 1, field: "_id"};
    }
    if (tokens.length > 1) {
      throw cursorSortUnsupported("Cursor pagination sorts by one field; send a single sort.");
    }
    const [token] = tokens;
    return token.startsWith("-")
      ? {direction: -1, field: token.slice(1)}
      : {direction: 1, field: token.replace(/^\+/, "")};
  }
  if (typeof sort === "object" && !Array.isArray(sort)) {
    const entries = Object.entries(sort as Record<string, unknown>);
    if (entries.length !== 1) {
      throw cursorSortUnsupported("Cursor pagination sorts by one field; send a single sort.");
    }
    const [[field, value]] = entries;
    const direction = SORT_DIRECTIONS[String(value).toLowerCase()];
    if (!direction) {
      throw cursorSortUnsupported(`Unsupported sort direction for ${field}: ${String(value)}.`);
    }
    return {direction, field};
  }
  throw cursorSortUnsupported("Cursor pagination needs a sort of one field.");
};

/**
 * The anchor's sort value as a range bound. Range comparisons do not cross BSON types, so only
 * scalar types are supported; objects and arrays throw 400 `cursor-sort-unsupported`.
 */
export const cursorSortValue = (value: unknown, field: string): unknown => {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value instanceof Date ||
    value instanceof mongoose.Types.ObjectId ||
    value instanceof mongoose.Types.Decimal128
  ) {
    return value;
  }
  throw cursorSortUnsupported(
    `Cursor pagination cannot sort by ${field}: its value is not a string, number, boolean, ` +
      "date, decimal or id."
  );
};

/**
 * The filter for rows strictly after the anchor in `(sortField, _id)` order. Null and missing
 * values sort lowest in MongoDB, so they come first ascending and last descending.
 */
export const buildCursorFilter = ({
  anchorId,
  anchorSortValue,
  direction,
  sortField,
}: {
  anchorId: unknown;
  anchorSortValue: unknown;
  direction: CursorSortDirection;
  sortField: string;
}): Record<string, unknown> => {
  const op = direction === 1 ? "$gt" : "$lt";
  if (sortField === "_id") {
    return {_id: {[op]: anchorId}};
  }
  const isNullAnchor = anchorSortValue === null || anchorSortValue === undefined;
  if (isNullAnchor) {
    const tie = {_id: {[op]: anchorId}, [sortField]: null};
    // Ascending, every non-null value is after a null anchor; descending, none is.
    return direction === 1 ? {$or: [{[sortField]: {$ne: null}}, tie]} : tie;
  }
  const branches: Record<string, unknown>[] = [
    {[sortField]: {[op]: anchorSortValue}},
    {_id: {[op]: anchorId}, [sortField]: anchorSortValue},
  ];
  if (direction === -1) {
    branches.push({[sortField]: null});
  }
  return {$or: branches};
};
