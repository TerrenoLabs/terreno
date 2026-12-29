import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

import {resolveTerrenoProjectRoot} from "../projectRoot.js";
import {
  findForbiddenOperator,
  findSensitiveCollection,
  isLoopbackMongoUri,
  redactRows,
} from "./databaseQueryGuards.js";
import {withLocalMongoDb} from "./localMongo.js";

const readEnvValue = (envPath: string, key: string): string | undefined => {
  if (!existsSync(envPath)) {
    return undefined;
  }
  const text = readFileSync(envPath, "utf-8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const k = trimmed.slice(0, eq).trim();
    if (k !== key) {
      continue;
    }
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    return v;
  }
  return undefined;
};

const QUERY_MAX_TIME_MS = 10_000;

const ALLOWED = new Set(["find", "aggregate", "countDocuments", "distinct"]);

/** Exported for unit tests; local `database_query` rejects filters that include these operators. */
/** @internal */
export const databaseQueryFilterUsesForbiddenOperators = (filter: unknown): boolean => {
  return findForbiddenOperator(filter ?? {}) !== undefined;
};

export interface DatabaseQueryArgs {
  collection: string;
  operation: string;
  filter?: unknown;
  pipeline?: unknown[];
  field?: string;
  limit?: number;
}

export const databaseQuery = async (args: DatabaseQueryArgs): Promise<string> => {
  const op = args.operation.trim();
  if (!ALLOWED.has(op)) {
    return `Unsupported operation "${op}". Allowed: ${[...ALLOWED].join(", ")}.`;
  }

  const forbidden = findForbiddenOperator(args.filter ?? {});
  if (forbidden) {
    return `Filter rejected: \`${forbidden}\` is not allowed (denied: $where, $function, $accumulator, $out, $merge).`;
  }

  if (op === "distinct") {
    const field = typeof args.field === "string" ? args.field : "";
    if (!field) {
      return "`field` is required for distinct.";
    }
  }

  if (op === "aggregate") {
    const pipeline = args.pipeline ?? [];
    if (!Array.isArray(pipeline)) {
      return "`pipeline` must be an array of aggregation stages.";
    }
    const forbiddenStage = findForbiddenOperator(pipeline);
    if (forbiddenStage) {
      return `Pipeline rejected: \`${forbiddenStage}\` is not allowed (denied: $where, $function, $accumulator, $out, $merge).`;
    }
  }

  const root = resolveTerrenoProjectRoot();
  const envPath = join(root, "backend", ".env");
  const mongoUri =
    process.env.MONGO_URI?.trim() ||
    readEnvValue(envPath, "MONGO_URI") ||
    readEnvValue(envPath, "MONGODB_URI");

  if (!mongoUri) {
    return "No Mongo URI found. Set `MONGO_URI` in `backend/.env` or export `MONGO_URI`.";
  }

  if (!isLoopbackMongoUri(mongoUri) && process.env.TERRENO_MCP_ALLOW_REMOTE_DB !== "1") {
    return "Refused: the Mongo URI points at a non-loopback host or uses `mongodb+srv://`. Set `TERRENO_MCP_ALLOW_REMOTE_DB=1` to query a remote database.";
  }

  const allowSensitive = process.env.TERRENO_MCP_ALLOW_SENSITIVE_DATA === "1";
  if (!allowSensitive) {
    const sensitive = findSensitiveCollection({
      collection: args.collection,
      operation: op,
      pipeline: args.pipeline,
    });
    if (sensitive) {
      return `Refused: collection \`${sensitive}\` holds credentials or sessions. Set \`TERRENO_MCP_ALLOW_SENSITIVE_DATA=1\` to query it.`;
    }
  }
  const redact = (rows: unknown[]): unknown[] => (allowSensitive ? rows : redactRows(rows));

  return withLocalMongoDb(mongoUri, async (db) => {
    const coll = db.collection(args.collection);
    const cap = Math.min(Math.max(args.limit ?? 50, 1), 200);

    if (op === "find") {
      const filter = (args.filter ?? {}) as Record<string, unknown>;
      const rows = await coll.find(filter, {maxTimeMS: QUERY_MAX_TIME_MS}).limit(cap).toArray();
      return JSON.stringify(
        {collection: args.collection, count: rows.length, rows: redact(rows)},
        null,
        2
      );
    }

    if (op === "aggregate") {
      const pipeline = args.pipeline ?? [];
      const rows = await coll
        .aggregate(pipeline as never[], {allowDiskUse: false, maxTimeMS: QUERY_MAX_TIME_MS})
        .limit(cap)
        .toArray();
      return JSON.stringify(
        {collection: args.collection, count: rows.length, rows: redact(rows)},
        null,
        2
      );
    }

    if (op === "countDocuments") {
      const filter = (args.filter ?? {}) as Record<string, unknown>;
      const count = await coll.countDocuments(filter, {maxTimeMS: QUERY_MAX_TIME_MS});
      return JSON.stringify({collection: args.collection, count}, null, 2);
    }

    if (op === "distinct") {
      const field = typeof args.field === "string" ? args.field : "";
      const filter = (args.filter ?? {}) as Record<string, unknown>;
      const values = await coll.distinct(field, filter, {maxTimeMS: QUERY_MAX_TIME_MS});
      const shown = values.slice(0, cap);
      // Wrapping in a row applies the key-based redaction to the distinct field's own name.
      const trimmed = allowSensitive
        ? shown
        : ((redactRows([{[field]: shown}])[0] as Record<string, unknown>)[field] as unknown[]);
      return JSON.stringify(
        {collection: args.collection, field, truncated: values.length > cap, values: trimmed},
        null,
        2
      );
    }

    return "Unreachable";
  });
};
