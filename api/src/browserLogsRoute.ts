import {appendFileSync, existsSync, mkdirSync, statSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import express from "express";
import {DateTime} from "luxon";
// Loads api.ts before the fetch core so its module cycle resolves in order.
import "./api";
import {defineRoutes, type RouteTable} from "./http/defineRoutes";
import {mountRoutes} from "./http/mountRoutes";
import {reply} from "./http/reply";
import {Permissions} from "./permissions";

const MAX_BATCH_ENTRIES = 100;
const MAX_LEVEL_LENGTH = 32;
const MAX_REQUEST_ID_LENGTH = 128;
const MAX_MESSAGE_LENGTH = 8000;
const MAX_STACK_LENGTH = 16_000;
const BROWSER_LOG_BODY_LIMIT_BYTES = 256 * 1024;
const BROWSER_LOG_BODY_LIMIT = "256kb";
const MAX_BROWSER_LOG_FILE_BYTES = 5 * 1024 * 1024;

const shouldEnableBrowserLogs = (): boolean => {
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  if (process.env.TERRENO_BROWSER_LOGS === "false" || process.env.TERRENO_BROWSER_LOGS === "0") {
    return false;
  }
  if (process.env.TERRENO_BROWSER_LOGS === "true" || process.env.TERRENO_BROWSER_LOGS === "1") {
    return true;
  }
  return process.env.NODE_ENV === "development";
};

interface BrowserLogPayload {
  level?: string;
  message?: unknown;
  requestId?: string;
  stack?: string;
  timestamp?: string;
}

const isLoopbackAddress = (address: string | undefined): boolean => {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
};

const isBrowserLogRequestAllowed = ({
  remoteAddress,
  user,
}: {
  remoteAddress: string | undefined;
  user: unknown;
}): boolean => {
  return Boolean(user) || isLoopbackAddress(remoteAddress);
};

/**
 * Dev-only ingestion for the Terreno MCP `read_logs` tool: POST batches of client
 * console / global error lines as JSONL under `.terreno/logs/browser.log`.
 */
export const addTerrenoDevBrowserLogsRoute = (app: express.Application): RouteTable | undefined => {
  if (!shouldEnableBrowserLogs()) {
    return undefined;
  }

  const table = defineRoutes("", {
    "POST /__terreno/browser-logs": {
      handler: ({body: rawBody, raw, user}) => {
        // Without Express there is no socket address, so only a signed-in caller is allowed.
        if (!isBrowserLogRequestAllowed({remoteAddress: raw?.req.socket.remoteAddress, user})) {
          return reply(403, {
            error: "Browser log ingestion requires a local or authenticated client",
          });
        }
        const parsedBodySize = Buffer.byteLength(JSON.stringify(rawBody ?? null));
        if (parsedBodySize > BROWSER_LOG_BODY_LIMIT_BYTES) {
          return reply(413, {error: "Browser log payload may not exceed 256 kB"});
        }
        const body = rawBody as {entries?: unknown} | undefined;
        if (!Array.isArray(body?.entries) || body.entries.length === 0) {
          return reply(400, {error: "Expected { entries: [...] }"});
        }
        if (body.entries.length > MAX_BATCH_ENTRIES) {
          return reply(413, {error: `A batch may contain at most ${MAX_BATCH_ENTRIES} entries`});
        }

        const logDir = join(process.cwd(), ".terreno", "logs");
        mkdirSync(logDir, {recursive: true});
        const path = join(logDir, "browser.log");
        const lines: string[] = [];

        for (const row of body.entries) {
          if (typeof row !== "object" || row === null) {
            continue;
          }
          const r = row as BrowserLogPayload;
          const level = (typeof r.level === "string" ? r.level : "info").slice(0, MAX_LEVEL_LENGTH);
          const rawMessage =
            typeof r.message === "string" ? r.message : JSON.stringify(r.message ?? "");
          lines.push(
            JSON.stringify({
              level,
              message: rawMessage.slice(0, MAX_MESSAGE_LENGTH),
              requestId:
                typeof r.requestId === "string"
                  ? r.requestId.slice(0, MAX_REQUEST_ID_LENGTH)
                  : undefined,
              source: "browser",
              stack: typeof r.stack === "string" ? r.stack.slice(0, MAX_STACK_LENGTH) : undefined,
              timestamp:
                typeof r.timestamp === "string" && r.timestamp
                  ? r.timestamp
                  : DateTime.now().toISO(),
            })
          );
        }

        if (lines.length > 0) {
          const payload = `${lines.join("\n")}\n`;
          const currentSize = existsSync(path) ? statSync(path).size : 0;
          if (currentSize + Buffer.byteLength(payload) > MAX_BROWSER_LOG_FILE_BYTES) {
            writeFileSync(path, payload, {encoding: "utf-8", mode: 0o600});
          } else {
            appendFileSync(path, payload, {encoding: "utf-8", mode: 0o600});
          }
        }

        return reply(204);
      },
      // The handler decides between a signed-in caller and a loopback client itself.
      permissions: [Permissions.IsAny],
    },
  });
  mountRoutes(app, table, {
    authenticate: false,
    middleware: () => [express.json({limit: BROWSER_LOG_BODY_LIMIT})],
  });
  return table;
};
