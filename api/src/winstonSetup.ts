/**
 * Everything in `@terreno/api` logging that needs the `winston` package. `logger.ts` loads this
 * module on first use, so a fetch-only bundle (Workers) never evaluates winston.
 */
import fs from "node:fs";
import {join} from "node:path";
import {inspect} from "node:util";
import winston from "winston";
import {buildTerrenoRequestLog, formatLogContextSuffix, type LoggingOptions} from "./logger";
import {getCurrentRequestContext, type RequestContext} from "./requestContext";

const isPrimitive = (val: unknown) => {
  return val === null || (typeof val !== "object" && typeof val !== "function");
};

const formatWithInspect = (val: unknown) => {
  const prefix = isPrimitive(val) ? "" : "\n";
  const shouldFormat = typeof val !== "string";

  return prefix + (shouldFormat ? inspect(val, {colors: true, depth: null}) : val);
};

const mergeActiveRequestIntoInfo = (
  info: winston.Logform.TransformableInfo,
  active: RequestContext
): winston.Logform.TransformableInfo => {
  const next: winston.Logform.TransformableInfo = {
    ...info,
    requestId: active.requestId,
    terrenoRequestLog: buildTerrenoRequestLog(active),
  };
  if (active.jobId) {
    next.jobId = active.jobId;
  }
  if (active.sessionId) {
    next.sessionId = active.sessionId;
  }
  if (active.userId) {
    next.userId = active.userId;
  }
  if (active.spanId) {
    next.spanId = active.spanId;
  }
  if (active.traceId) {
    next.traceId = active.traceId;
  }
  if (active.traceSampled !== undefined) {
    next.traceSampled = active.traceSampled;
  }
  return next;
};

const addRequestContextFormat = winston.format((info) => {
  const active = getCurrentRequestContext();
  if (!active) {
    return {...info};
  }
  return mergeActiveRequestIntoInfo(info, active);
});

const formatContext = (info: winston.Logform.TransformableInfo): string => {
  return formatLogContextSuffix({
    jobId: info.jobId as string | undefined,
    requestId: info.requestId as string | undefined,
    sessionId: info.sessionId as string | undefined,
    terrenoLabels: info.terrenoLabels as Record<string, string> | undefined,
    terrenoLogPrefix: info.terrenoLogPrefix as string | undefined,
    traceId: info.traceId as string | undefined,
    userId: info.userId as string | undefined,
  });
};

// Winston doesn't operate like console.log by default, e.g. `logger.error('error',
// error)` only prints the message and no args. Add handling for all the args,
// while also supporting splat logging.
const printf = (timestamp = false) => {
  return (info: winston.Logform.TransformableInfo) => {
    const msg = formatWithInspect(info.message);
    const splatKey = Symbol.for("splat") as unknown as keyof winston.Logform.TransformableInfo;
    const splatArgs = (info[splatKey] || []) as unknown[];
    const rest = splatArgs.map((data) => formatWithInspect(data)).join(" ");
    const context = formatContext(info);
    if (timestamp) {
      return `${info.timestamp} - ${info.level}: ${msg}${context} ${rest}`;
    }
    return `${info.level}: ${msg}${context} ${rest}`;
  };
};

let terrenoDevJsonlAttached = false;

const shouldAttachTerrenoDevJsonl = (): boolean => {
  if (process.env.TERRENO_LOG_FILE === "false" || process.env.TERRENO_LOG_FILE === "0") {
    return false;
  }
  if (process.env.TERRENO_LOG_FILE === "true" || process.env.TERRENO_LOG_FILE === "1") {
    return true;
  }
  return process.env.NODE_ENV !== "production";
};

const attachTerrenoDevJsonlTransportIfEnabled = (
  logger: winston.Logger,
  options?: {disable?: boolean}
): void => {
  if (options?.disable) {
    return;
  }
  if (!shouldAttachTerrenoDevJsonl()) {
    return;
  }
  if (terrenoDevJsonlAttached) {
    return;
  }
  const logDir = join(process.cwd(), ".terreno", "logs");
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, {recursive: true});
  }
  const maxBytes = 5 * 1024 * 1024;
  logger.add(
    new winston.transports.File({
      filename: join(logDir, "app.log"),
      format: winston.format.combine(
        addRequestContextFormat(),
        winston.format.timestamp(),
        winston.format.json()
      ),
      handleExceptions: true,
      handleRejections: true,
      level: "debug",
      maxFiles: 3,
      maxsize: maxBytes,
      options: {flags: "a", mode: 0o600},
    })
  );
  terrenoDevJsonlAttached = true;
};

// Setup a global, default rejection handler.
winston.add(
  new winston.transports.Console({
    debugStdout: true,
    format: winston.format.combine(
      addRequestContextFormat(),
      winston.format.colorize(),
      winston.format.simple(),
      winston.format.printf(printf(false))
    ),
    handleExceptions: true,
    handleRejections: true,
    level: "error",
  })
);

/** Builds the default console logger, the one `logger.ts` writes through. */
export const createWinstonLogger = (): winston.Logger => {
  const winstonLogger = winston.createLogger({
    format: addRequestContextFormat(),
    level: "debug",
    transports: [
      new winston.transports.Console({
        debugStdout: true,
        format: winston.format.combine(
          addRequestContextFormat(),
          winston.format.colorize(),
          winston.format.simple(),
          winston.format.printf(printf(false))
        ),
        handleExceptions: true,
        handleRejections: true,
        level: "debug",
      }),
    ],
  });
  attachTerrenoDevJsonlTransportIfEnabled(winstonLogger);
  return winstonLogger;
};

/** Replaces the logger's transports from `setupLogging` options. */
export const applyLoggingOptions = (
  winstonLogger: winston.Logger,
  options?: LoggingOptions
): void => {
  winstonLogger.clear();
  terrenoDevJsonlAttached = false;
  if (!options?.disableConsoleLogging) {
    const formats: winston.Logform.Format[] = [addRequestContextFormat(), winston.format.simple()];
    if (!options?.disableConsoleColors) {
      formats.push(winston.format.colorize());
    }
    formats.push(winston.format.printf(printf(options?.showConsoleTimestamps)));
    winstonLogger.add(
      new winston.transports.Console({
        debugStdout: !options?.level || options?.level === "debug",
        format: winston.format.combine(...formats),
        level: options?.level ?? "debug",
      })
    );
  }
  if (!options?.disableFileLogging) {
    const logDirectory = options?.logDirectory ?? "./log";
    if (!fs.existsSync(logDirectory)) {
      fs.mkdirSync(logDirectory, {recursive: true});
    }

    const FILE_LOG_DEFAULTS = {
      colorize: false,
      compress: true,
      dirname: logDirectory,
      format: winston.format.combine(addRequestContextFormat(), winston.format.simple()),
      // 30 days of retention
      maxFiles: 30,
      // 50MB max file size
      maxSize: 1024 * 1024 * 50,
      // Only readable by server user
      options: {mode: 0o600},
    };

    winstonLogger.add(
      new winston.transports.Stream({
        ...FILE_LOG_DEFAULTS,
        handleExceptions: true,
        level: "error",
        // Use stream so we can open log in append mode rather than overwriting.
        stream: fs.createWriteStream("error.log", {flags: "a"}),
      })
    );

    winstonLogger.add(
      new winston.transports.Stream({
        ...FILE_LOG_DEFAULTS,
        level: "info",
        // Use stream so we can open log in append mode rather than overwriting.
        stream: fs.createWriteStream("out.log", {flags: "a"}),
      })
    );
    if (!options?.level || options?.level === "debug") {
      winstonLogger.add(
        new winston.transports.Stream({
          ...FILE_LOG_DEFAULTS,
          level: "debug",
          // Use stream so we can open log in append mode rather than overwriting.
          stream: fs.createWriteStream("debug.log", {flags: "a"}),
        })
      );
    }
  }

  if (options?.transports) {
    for (const transport of options.transports) {
      winstonLogger.add(transport);
    }
  }

  attachTerrenoDevJsonlTransportIfEnabled(winstonLogger, {
    disable: options?.disableTerrenoDevJsonlLog === true,
  });
};
