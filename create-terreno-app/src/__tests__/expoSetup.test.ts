import {describe, expect, test} from "bun:test";
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {
  type ExpoCommand,
  type ExpoCommandRunner,
  formatExpoSteps,
  isValidBundleId,
  parseExpoPlatforms,
  runExpoCommand,
  setupExpo,
  validateExpoFlags,
} from "../expoSetup.js";

interface FakeRunner {
  calls: string[];
  run: ExpoCommandRunner;
}

/** Records each command as one string and fails the commands whose text matches `failing`. */
const createRunner = (failing: string[] = []): FakeRunner => {
  const calls: string[] = [];
  const run = (command: ExpoCommand): {exitCode: number; stdout: string} => {
    const text = [command.command, ...command.args].join(" ");
    calls.push(text);
    const isFailing = failing.some((fragment) => text.includes(fragment));
    return {exitCode: isFailing ? 1 : 0, stdout: text.endsWith("whoami") ? "josh\n" : ""};
  };
  return {calls, run};
};

const withFrontend = (installed: boolean, body: (frontendPath: string) => void): void => {
  const frontendPath = mkdtempSync(join(tmpdir(), "create-terreno-app-expo-"));
  try {
    if (installed) {
      mkdirSync(join(frontendPath, "node_modules", "expo"), {recursive: true});
    }
    body(frontendPath);
  } finally {
    rmSync(frontendPath, {force: true, recursive: true});
  }
};

describe("setupExpo", () => {
  test("installs, reuses the signed-in account, creates the project, and sets up credentials", () => {
    withFrontend(false, (frontendPath) => {
      const runner = createRunner();
      const result = setupExpo({
        frontendPath,
        hasToken: false,
        isInteractive: true,
        run: runner.run,
      });

      expect(result.success).toBe(true);
      expect(runner.calls).toEqual([
        "bun install",
        "bunx eas-cli@27 whoami",
        "bunx eas-cli@27 init",
        "bunx eas-cli@27 credentials:configure-build --platform android --profile production",
        "bunx eas-cli@27 credentials:configure-build --platform ios --profile production",
      ]);
      expect(result.steps.map((step) => step.status)).toEqual([
        "done",
        "done",
        "done",
        "done",
        "done",
      ]);
      expect(result.steps[1]?.detail).toBe("signed in as josh");
    });
  });

  test("signs in from a terminal when nobody is signed in", () => {
    withFrontend(true, (frontendPath) => {
      const runner = createRunner(["whoami"]);
      const result = setupExpo({
        frontendPath,
        hasToken: false,
        isInteractive: true,
        platforms: [],
        run: runner.run,
      });

      expect(result.success).toBe(true);
      expect(runner.calls).toEqual([
        "bunx eas-cli@27 whoami",
        "bunx eas-cli@27 login",
        "bunx eas-cli@27 init",
      ]);
      expect(result.steps[0]).toMatchObject({name: "dependencies", status: "skipped"});
    });
  });

  test("stops before creating a project when sign-in fails", () => {
    withFrontend(true, (frontendPath) => {
      const runner = createRunner(["whoami", "login"]);
      const result = setupExpo({
        frontendPath,
        hasToken: false,
        isInteractive: true,
        run: runner.run,
      });

      expect(result.success).toBe(false);
      expect(runner.calls).not.toContain("bunx eas-cli@27 init");
      expect(result.steps.at(-1)).toMatchObject({name: "login", status: "failed"});
    });
  });

  test("without a terminal it needs EXPO_TOKEN and never prompts", () => {
    withFrontend(true, (frontendPath) => {
      const runner = createRunner(["whoami"]);
      const result = setupExpo({
        frontendPath,
        hasToken: false,
        isInteractive: false,
        run: runner.run,
      });

      expect(result.success).toBe(false);
      expect(runner.calls).toEqual(["bunx eas-cli@27 whoami"]);
      expect(result.steps.at(-1)?.detail).toContain("EXPO_TOKEN");
    });
  });

  test("with EXPO_TOKEN and no terminal it creates the project and skips credentials", () => {
    withFrontend(true, (frontendPath) => {
      const runner = createRunner();
      const result = setupExpo({
        account: "acme",
        frontendPath,
        hasToken: true,
        isInteractive: false,
        platforms: ["ios"],
        run: runner.run,
      });

      expect(result.success).toBe(true);
      expect(runner.calls).toEqual([
        "bunx eas-cli@27 init --account acme --non-interactive --force",
      ]);
      expect(result.steps.at(-1)).toMatchObject({
        name: "credentials:ios",
        status: "skipped",
      });
      expect(result.steps.at(-1)?.command).toContain(
        "bunx eas-cli@27 credentials:configure-build --platform ios --profile production"
      );
    });
  });

  test("stops when dependencies or the project cannot be set up", () => {
    withFrontend(false, (frontendPath) => {
      const runner = createRunner(["bun install"]);
      const result = setupExpo({frontendPath, hasToken: true, run: runner.run});
      expect(result.success).toBe(false);
      expect(runner.calls).toEqual(["bun install"]);
    });
    withFrontend(true, (frontendPath) => {
      const runner = createRunner(["init"]);
      const result = setupExpo({
        frontendPath,
        hasToken: true,
        isInteractive: true,
        run: runner.run,
      });
      expect(result.success).toBe(false);
      expect(result.steps.at(-1)).toMatchObject({name: "project", status: "failed"});
    });
  });

  test("a credentials failure is reported without failing the setup", () => {
    withFrontend(true, (frontendPath) => {
      const runner = createRunner(["--platform ios"]);
      const lines: string[] = [];
      const result = setupExpo({
        frontendPath,
        hasToken: true,
        isInteractive: true,
        run: runner.run,
        write: (line) => lines.push(line),
      });

      expect(result.success).toBe(true);
      expect(result.steps.at(-1)).toMatchObject({name: "credentials:ios", status: "failed"});
      expect(lines).toContain("Setting up android build credentials...");
      const summary = formatExpoSteps(result.steps).join("\n");
      expect(summary).toContain("credentials:android: done (configured)");
      expect(summary).toContain("run: cd ");
    });
  });
});

describe("isValidBundleId", () => {
  test("accepts ids valid on both iOS and Android", () => {
    expect(isValidBundleId("com.example.myApp2")).toBe(true);
    expect(isValidBundleId("myapp")).toBe(false);
    expect(isValidBundleId("com.example.my-app")).toBe(false);
    expect(isValidBundleId("com.example.my_app")).toBe(false);
    expect(isValidBundleId("com.2example.app")).toBe(false);
  });
});

describe("parseExpoPlatforms", () => {
  test("maps all, one platform, and rejects anything else", () => {
    expect(parseExpoPlatforms("all")).toEqual(["android", "ios"]);
    expect(parseExpoPlatforms("ios")).toEqual(["ios"]);
    expect(parseExpoPlatforms("windows")).toBeUndefined();
  });
});

describe("setupExpo output", () => {
  test("quotes a frontend path with spaces in the rerun command", () => {
    const frontendPath = mkdtempSync(join(tmpdir(), "create terreno app expo "));
    try {
      const result = setupExpo({
        frontendPath,
        hasToken: false,
        isInteractive: false,
        run: (command) => ({exitCode: command.command === "bun" ? 1 : 0, stdout: ""}),
      });
      expect(result.steps[0].command).toBe(`cd '${frontendPath}' && bun install`);
    } finally {
      rmSync(frontendPath, {force: true, recursive: true});
    }
  });

  test("passes outputToStderr to every command", () => {
    withFrontend(false, (frontendPath) => {
      const flags: boolean[] = [];
      setupExpo({
        frontendPath,
        hasToken: true,
        isInteractive: false,
        outputToStderr: true,
        run: (command) => {
          flags.push(command.outputToStderr);
          return {exitCode: 0, stdout: ""};
        },
      });
      expect(flags).toEqual([true, true]);
    });
  });

  test("the default runner keeps command output off stdout when asked to", () => {
    const modulePath = join(import.meta.dir, "..", "expoSetup.ts");
    const script = `
      const {runExpoCommand} = await import(${JSON.stringify(modulePath)});
      const result = runExpoCommand({
        args: ["-e", "console.log('child noise')"],
        command: "bun",
        cwd: process.cwd(),
        inheritStdio: true,
        outputToStderr: true,
      });
      console.log(JSON.stringify({exitCode: result.exitCode}));
    `;
    const child = spawnSync("bun", ["-e", script], {encoding: "utf8"});
    expect(JSON.parse(child.stdout)).toEqual({exitCode: 0});
    expect(child.stderr).toContain("child noise");
  });
});

describe("runExpoCommand", () => {
  const base = {args: ["-e", "console.log('captured')"], command: "bun", cwd: process.cwd()};

  test("captures stdout when the terminal is not handed over", () => {
    const result = runExpoCommand({...base, inheritStdio: false, outputToStderr: false});
    expect(result).toEqual({exitCode: 0, stdout: "captured\n"});
  });

  test("returns no stdout when the command's output goes to stderr", () => {
    const result = runExpoCommand({...base, inheritStdio: true, outputToStderr: true});
    expect(result).toEqual({exitCode: 0, stdout: ""});
  });
});

describe("validateExpoFlags", () => {
  test("accepts valid flags and returns the platforms", () => {
    expect(validateExpoFlags({bundleId: "com.acme.app", expo: true, expoPlatform: "ios"})).toEqual({
      errors: [],
      platforms: ["ios"],
    });
  });

  test("rejects a bad bundle id, a bad platform, and Expo flags without --expo", () => {
    const {errors} = validateExpoFlags({
      bundleId: "nope",
      expo: false,
      expoAccount: "acme",
      expoPlatform: "windows",
    });
    expect(errors).toHaveLength(3);
    expect(errors[2]).toBe("--expo-account and --expo-platform require --expo");
  });
});
