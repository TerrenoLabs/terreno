import {afterEach, beforeEach, describe, expect, it, spyOn} from "bun:test";

import {isAPIError} from "./errors";
import {logger} from "./logger";
import {createSecureDefaultsReporter, resolveSecureDefaultsMode} from "./secureDefaults";

describe("secureDefaults", () => {
  const originalMode = process.env.TERRENO_SECURE_DEFAULTS;

  beforeEach(() => {
    delete process.env.TERRENO_SECURE_DEFAULTS;
  });

  afterEach(() => {
    if (originalMode === undefined) {
      delete process.env.TERRENO_SECURE_DEFAULTS;
    } else {
      process.env.TERRENO_SECURE_DEFAULTS = originalMode;
    }
  });

  describe("resolveSecureDefaultsMode", () => {
    it("defaults to warn with no option and no env", () => {
      expect(resolveSecureDefaultsMode()).toBe("warn");
    });

    it("reads enforce from the environment", () => {
      process.env.TERRENO_SECURE_DEFAULTS = "enforce";
      expect(resolveSecureDefaultsMode()).toBe("enforce");
    });

    it("prefers the option over the environment", () => {
      process.env.TERRENO_SECURE_DEFAULTS = "enforce";
      expect(resolveSecureDefaultsMode("warn")).toBe("warn");
    });

    it("throws naming the variable for an unknown env value", () => {
      process.env.TERRENO_SECURE_DEFAULTS = "strict";
      expect(() => resolveSecureDefaultsMode()).toThrow("TERRENO_SECURE_DEFAULTS");
    });
  });

  describe("createSecureDefaultsReporter", () => {
    it("exposes the mode", () => {
      expect(createSecureDefaultsReporter({mode: "enforce"}).mode).toBe("enforce");
    });

    it("warns once per code and key", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => logger);
      const reporter = createSecureDefaultsReporter({mode: "warn"});
      reporter.report({code: "weak-secret", key: "TOKEN_SECRET", message: "Too short."});
      reporter.report({code: "weak-secret", key: "TOKEN_SECRET", message: "Too short."});
      expect(warn).toHaveBeenCalledTimes(1);
      reporter.report({code: "weak-secret", key: "SESSION_SECRET", message: "Too short."});
      expect(warn).toHaveBeenCalledTimes(2);
      warn.mockRestore();
    });

    it("formats the warning with the code, the 59 note, and the enforce hint", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => logger);
      createSecureDefaultsReporter({mode: "warn"}).report({
        code: "weak-secret",
        key: "TOKEN_SECRET",
        message: "TOKEN_SECRET is too short.",
      });
      const text = String(warn.mock.calls[0]?.[0]);
      expect(text).toContain("[secure-defaults] weak-secret: TOKEN_SECRET is too short.");
      expect(text).toContain("This becomes the default in Terreno 59.");
      expect(text).toContain('Set secureDefaults: "enforce" to adopt it now.');
      warn.mockRestore();
    });

    it("does not log in enforce mode for report", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => logger);
      createSecureDefaultsReporter({mode: "enforce"}).report({code: "x", message: "m"});
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("warns instead of throwing for reportOrThrow in warn mode", () => {
      const warn = spyOn(logger, "warn").mockImplementation(() => logger);
      const reporter = createSecureDefaultsReporter({mode: "warn"});
      expect(() => reporter.reportOrThrow({code: "x", message: "m"})).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it("throws a 500 APIError in enforce mode for reportOrThrow", () => {
      const reporter = createSecureDefaultsReporter({mode: "enforce"});
      let thrown: unknown;
      try {
        reporter.reportOrThrow({code: "weak-secret", key: "TOKEN_SECRET", message: "Bad."});
      } catch (error) {
        thrown = error;
      }
      expect(isAPIError(thrown)).toBe(true);
      const apiError = thrown as {status: number; title: string};
      expect(apiError.status).toBe(500);
      expect(apiError.title).toBe("[secure-defaults] weak-secret: Bad.");
    });
  });
});
