import {appendFileSync, mkdirSync} from "node:fs";
import path from "node:path";

import {MongoClient} from "mongodb";

import type {CliIo} from "../io";
import type {SpawnedProcess, SpawnOptions} from "./processes";

const PROBE_TIMEOUT_MS = 2000;
const READY_TIMEOUT_MS = 60_000;
const READY_INTERVAL_MS = 250;
const STOP_TIMEOUT_MS = 15_000;
const DEFAULT_SET_NAME = "rs0";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ALREADY_INITIALIZED = 23;

type MongoKind = "replicaSet" | "standalone" | "unreachable" | "wrongSetName";

interface MongoProbe {
  kind: MongoKind;
  setName?: string;
}

export interface MongoDeps {
  resolveBinary: () => Promise<string>;
  spawn: (options: SpawnOptions) => SpawnedProcess;
}

export interface DevMongo {
  managed: boolean;
  stop: () => Promise<void>;
  uri: string;
}

interface ParsedMongoUri {
  database: string;
  host: string;
  port: string;
  prefix: string;
  query: string;
  setName?: string;
  srv: boolean;
}

const parseMongoUri = (uri: string): ParsedMongoUri => {
  const srv = uri.startsWith("mongodb+srv://");
  const rest = uri.replace(/^mongodb(\+srv)?:\/\//, "");
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const tail = slash === -1 ? "" : rest.slice(slash + 1);
  const [database = "", query = ""] = tail.split("?");
  const at = authority.lastIndexOf("@");
  const credentials = at === -1 ? "" : authority.slice(0, at + 1);
  const firstHost = (at === -1 ? authority : authority.slice(at + 1)).split(",")[0] ?? "";
  let host = firstHost;
  let port = "27017";
  const bracket = firstHost.match(/^\[(.+)\](?::(\d+))?$/);
  if (bracket) {
    host = bracket[1] ?? "";
    port = bracket[2] ?? port;
  } else if (firstHost.includes(":")) {
    const colon = firstHost.lastIndexOf(":");
    host = firstHost.slice(0, colon);
    port = firstHost.slice(colon + 1);
  }
  const setName = new URLSearchParams(query).get("replicaSet") ?? undefined;
  return {
    database,
    host,
    port,
    prefix: credentials,
    query,
    setName,
    srv,
  };
};

const hostPort = (parsed: ParsedMongoUri): string => `${parsed.host}:${parsed.port}`;

// Options the probe must keep to reach a TLS-only or non-default-auth server.
const PROBE_OPTION_NAMES = [
  "tls",
  "ssl",
  "tlsAllowInvalidCertificates",
  "tlsAllowInvalidHostnames",
  "tlsCAFile",
  "tlsCertificateKeyFile",
  "tlsCertificateKeyFilePassword",
  "authSource",
  "authMechanism",
];

const directUri = (parsed: ParsedMongoUri): string => {
  const params = new URLSearchParams({directConnection: "true"});
  const original = new URLSearchParams(parsed.query);
  for (const name of PROBE_OPTION_NAMES) {
    const value = original.get(name);
    if (value !== null) {
      params.set(name, value);
    }
  }
  return `mongodb://${parsed.prefix}${parsed.host.includes(":") ? `[${parsed.host}]` : parsed.host}:${parsed.port}/?${params.toString()}`;
};

/** True when every listed host is loopback and the URI is not an SRV record. */
export const isLoopbackOnlyUri = (uri: string): boolean => {
  if (uri.startsWith("mongodb+srv://")) {
    return false;
  }
  const rest = uri.replace(/^mongodb:\/\//, "");
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const hosts = authority.slice(authority.lastIndexOf("@") + 1).split(",");
  return hosts.every((entry) => {
    const bracket = /^\[([^\]]+)\]/.exec(entry);
    const host =
      bracket?.[1] ?? (entry.includes(":") ? entry.slice(0, entry.lastIndexOf(":")) : entry);
    return LOOPBACK_HOSTS.has(host);
  });
};

/** Adds directConnection=true so a forced seed writes only to the host it was approved for. */
export const pinSeedUri = (uri: string): string => {
  if (/[?&]directConnection=/.test(uri)) {
    return uri;
  }
  return `${uri}${uri.includes("?") ? "&" : "?"}directConnection=true`;
};

const withClient = async <T>(
  uri: string,
  timeoutMs: number,
  action: (client: MongoClient) => Promise<T>
): Promise<T> => {
  const client = new MongoClient(uri, {
    connectTimeoutMS: timeoutMs,
    serverSelectionTimeoutMS: timeoutMs,
  });
  try {
    await client.connect();
    return await action(client);
  } finally {
    await client.close().catch(() => {});
  }
};

/** Classifies the server at `uri` with a direct `hello`, ignoring any replicaSet= option. */
export const probeMongo = async ({uri}: {uri: string}): Promise<MongoProbe> => {
  const parsed = parseMongoUri(uri);
  const target = parsed.srv ? uri : directUri(parsed);
  try {
    const hello = await withClient(target, PROBE_TIMEOUT_MS, (client) =>
      client.db("admin").command({hello: 1})
    );
    const setName = typeof hello.setName === "string" ? hello.setName : undefined;
    if (!setName) {
      return {kind: "standalone"};
    }
    if (parsed.setName && parsed.setName !== setName) {
      return {kind: "wrongSetName", setName};
    }
    return {kind: "replicaSet", setName};
  } catch {
    return {kind: "unreachable"};
  }
};

const defaultResolveBinary = async (): Promise<string> => {
  const {MongoBinary} = await import("mongodb-memory-server-core");
  return MongoBinary.getPath();
};

export const defaultMongoDeps = (spawn: MongoDeps["spawn"]): MongoDeps => ({
  resolveBinary: defaultResolveBinary,
  spawn,
});

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const initiateAndWait = async ({
  exitedEarly,
  host,
  isCancelled,
  port,
  setName,
}: {
  exitedEarly: () => boolean;
  isCancelled: () => boolean;
  host: string;
  port: string;
  setName: string;
}): Promise<void> => {
  const target = `mongodb://${host}:${port}/?directConnection=true`;
  let initiated = false;
  let lastError: unknown;
  for (let waited = 0; waited < READY_TIMEOUT_MS; waited += READY_INTERVAL_MS) {
    if (isCancelled()) {
      throw new Error("Cancelled while waiting for MongoDB to become a primary.");
    }
    if (exitedEarly()) {
      throw new Error("mongod exited before it was ready. See mongod.log in the dev data dir.");
    }
    try {
      const ready = await withClient(target, PROBE_TIMEOUT_MS, async (client) => {
        const admin = client.db("admin");
        if (!initiated) {
          try {
            await admin.command({
              replSetInitiate: {_id: setName, members: [{_id: 0, host: `${host}:${port}`}]},
            });
          } catch (error) {
            if ((error as {code?: number}).code !== ALREADY_INITIALIZED) {
              throw error;
            }
          }
          initiated = true;
        }
        const hello = await admin.command({hello: 1});
        return hello.isWritablePrimary === true;
      });
      if (ready) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(READY_INTERVAL_MS);
  }
  throw new Error(`mongod did not become a primary within 60 s (${errorMessage(lastError)}).`);
};

/**
 * Makes a replica-set MongoDB available at `uri`: reuses one that is running, otherwise starts a
 * persistent local `mongod`. Throws an Error with the user-facing message when it cannot.
 */
export const ensureDevMongo = async ({
  dataDir,
  deps,
  io,
  isCancelled = () => false,
  uri,
}: {
  dataDir: string;
  deps: MongoDeps;
  io: CliIo;
  isCancelled?: () => boolean;
  uri: string;
}): Promise<DevMongo> => {
  const parsed = parseMongoUri(uri);
  const probe = await probeMongo({uri});
  const location = hostPort(parsed);

  if (probe.kind === "replicaSet") {
    return {managed: false, stop: async () => {}, uri};
  }
  if (probe.kind === "standalone") {
    throw new Error(
      `MongoDB at ${location} is a standalone server. Terreno sync and realtime need a replica set. Stop it and run terreno dev again (it starts one for you), or restart it with --replSet rs0 and run rs.initiate().`
    );
  }
  if (probe.kind === "wrongSetName") {
    throw new Error(
      `MongoDB at ${location} is replica set "${probe.setName}" but MONGO_URI asks for "${parsed.setName}". Change replicaSet= in backend/.env.`
    );
  }
  if (parsed.srv || !LOOPBACK_HOSTS.has(parsed.host)) {
    throw new Error(
      `Cannot reach MongoDB at ${location}. terreno dev only starts a local MongoDB; check MONGO_URI in backend/.env.`
    );
  }

  const setName = parsed.setName ?? DEFAULT_SET_NAME;
  io.stdout("Downloading MongoDB (one time, about 100 MB)...");
  let binary: string;
  try {
    binary = await deps.resolveBinary();
  } catch (error) {
    throw new Error(
      `Could not download a MongoDB binary for this platform (${errorMessage(error)}). Install MongoDB yourself and start it with --replSet rs0, or set MONGO_URI to a replica set.`
    );
  }

  const dbPath = path.join(dataDir, "mongo");
  const logPath = path.join(dataDir, "mongod.log");
  mkdirSync(dbPath, {recursive: true});
  const proc = deps.spawn({
    command: [
      binary,
      "--replSet",
      setName,
      "--port",
      parsed.port,
      "--bind_ip",
      "127.0.0.1",
      "--dbpath",
      dbPath,
    ],
    cwd: dataDir,
    env: {},
    onLine: (line) => {
      try {
        appendFileSync(logPath, `${line}\n`);
      } catch {
        // The log is a convenience; never fail the run over it.
      }
    },
  });
  let hasExited = false;
  const exited = proc.exited.then((code) => {
    hasExited = true;
    return code;
  });

  const stop = async (): Promise<void> => {
    if (hasExited) {
      return;
    }
    proc.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_TIMEOUT_MS);
    });
    const didTimeOut = await Promise.race([exited.then(() => false), timedOut]);
    clearTimeout(timer);
    if (didTimeOut) {
      proc.kill("SIGKILL");
      await exited;
    }
  };

  try {
    await initiateAndWait({
      exitedEarly: () => hasExited,
      host: "127.0.0.1",
      isCancelled,
      port: parsed.port,
      setName,
    });
  } catch (error) {
    await stop();
    throw error;
  }

  const rewritten = `mongodb://${parsed.prefix}127.0.0.1:${parsed.port}/${parsed.database}${
    parsed.query ? `?${parsed.query}` : ""
  }`;
  return {managed: true, stop, uri: rewritten};
};

export const defaultMongoUri = (backendDir: string): string => {
  const name = path.basename(path.dirname(backendDir)).replace(/-/g, "_");
  return `mongodb://127.0.0.1:27017/${name}?replicaSet=${DEFAULT_SET_NAME}`;
};

export const mongoHostPort = (uri: string): string => hostPort(parseMongoUri(uri));
