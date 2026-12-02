import {APIError} from "./errors";
import {logger} from "./logger";

export type SecureDefaultsMode = "warn" | "enforce";

export interface SecureDefaultsReportArgs {
  code: string;
  key?: string;
  message: string;
}

export interface SecureDefaultsReporter {
  mode: SecureDefaultsMode;
  /** warn mode: logger.warn once per code+key. enforce mode: no log; the caller applies the strict default. */
  report: (args: SecureDefaultsReportArgs) => void;
  /** warn mode: same as report. enforce mode: throws APIError 500. */
  reportOrThrow: (args: SecureDefaultsReportArgs) => void;
}

const MODES: SecureDefaultsMode[] = ["warn", "enforce"];
const MIN_SECRET_LENGTH = 32;
// Keys can come from request paths, so each code remembers a bounded number of them.
const MAX_KEYS_PER_CODE = 50;
const SECRET_ENV_KEYS = [
  "TOKEN_SECRET",
  "REFRESH_TOKEN_SECRET",
  "SESSION_SECRET",
  "BETTER_AUTH_SECRET",
];
const KNOWN_EXAMPLE_SECRETS = new Set([
  "your-secret-key-here",
  "your-refresh-secret-key-here",
  "your-session-secret-here",
  "dev-token-secret",
  "dev-refresh-secret",
  "dev-session-secret",
  "terreno-example-better-auth-secret-dev-only-32",
  "secret",
  "changeme",
]);

/** The option wins, then env TERRENO_SECURE_DEFAULTS, then "warn". An unknown env value throws. */
export const resolveSecureDefaultsMode = (option?: SecureDefaultsMode): SecureDefaultsMode => {
  if (option) {
    return option;
  }
  const envValue = process.env.TERRENO_SECURE_DEFAULTS;
  if (!envValue) {
    return "warn";
  }
  if (!MODES.includes(envValue as SecureDefaultsMode)) {
    throw new APIError({
      status: 500,
      title: `TERRENO_SECURE_DEFAULTS must be "warn" or "enforce"`,
    });
  }
  return envValue as SecureDefaultsMode;
};

export const createSecureDefaultsReporter = ({
  mode,
}: {
  mode: SecureDefaultsMode;
}): SecureDefaultsReporter => {
  const warned = new Set<string>();
  const keysPerCode = new Map<string, number>();

  const warnOnce = ({code, key, message}: SecureDefaultsReportArgs): void => {
    const id = `${code}:${key ?? ""}`;
    if (warned.has(id)) {
      return;
    }
    const keyCount = keysPerCode.get(code) ?? 0;
    if (keyCount >= MAX_KEYS_PER_CODE) {
      return;
    }
    keysPerCode.set(code, keyCount + 1);
    warned.add(id);
    logger.warn(
      `[secure-defaults] ${code}: ${message} This becomes the default in Terreno 59. Set secureDefaults: "enforce" to adopt it now.`
    );
  };

  const report = (args: SecureDefaultsReportArgs): void => {
    if (mode === "enforce") {
      return;
    }
    warnOnce(args);
  };

  const reportOrThrow = (args: SecureDefaultsReportArgs): void => {
    if (mode === "enforce") {
      throw new APIError({status: 500, title: `[secure-defaults] ${args.code}: ${args.message}`});
    }
    warnOnce(args);
  };

  return {mode, report, reportOrThrow};
};

/** Checks each set auth secret in production. Messages name the variable, never its value. */
export const checkSecretStrength = (reporter: SecureDefaultsReporter): void => {
  if (process.env.NODE_ENV !== "production") {
    return;
  }
  for (const key of SECRET_ENV_KEYS) {
    const value = process.env[key];
    if (!value) {
      continue;
    }
    if (value.length < MIN_SECRET_LENGTH) {
      reporter.reportOrThrow({
        code: "weak-secret",
        key,
        message: `${key} needs at least ${MIN_SECRET_LENGTH} characters.`,
      });
      continue;
    }
    if (KNOWN_EXAMPLE_SECRETS.has(value)) {
      reporter.reportOrThrow({
        code: "weak-secret",
        key,
        message: `${key} is a known example value.`,
      });
    }
  }
};
