import {describe, expect, it} from "bun:test";
import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

import {SUITE_PACKAGES} from "./packages";

const ROOT = join(import.meta.dir, "..", "..", "..");

interface Suite {
  analysis?: string;
  name: string;
  options?: {"full-test-run-paths"?: string[]};
  run?: string;
}

const readSuites = (pkg: string): Suite[] => {
  const text = readFileSync(join(ROOT, pkg, ".circleci", "test-suites.yml"), "utf8");
  return text
    .split(/^---$/m)
    .map((doc) => Bun.YAML.parse(doc) as Suite | null)
    .filter((doc): doc is Suite => Boolean(doc));
};

/** The package's `test:ci` command, following one `bun run <script>` indirection. */
const testCiCommand = (pkg: string): string => {
  const {scripts} = JSON.parse(readFileSync(join(ROOT, pkg, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const command = scripts["test:ci"];
  const indirect = /^bun run ([\w:-]+)$/.exec(command)?.[1];
  return indirect ? scripts[indirect] : command;
};

const packagePreloads = (pkg: string): string[] => {
  const bunfig = Bun.TOML.parse(readFileSync(join(ROOT, pkg, "bunfig.toml"), "utf8")) as {
    test?: {preload?: string[] | string};
  };
  const preload = bunfig.test?.preload ?? [];
  return (Array.isArray(preload) ? preload : [preload])
    .filter((path) => !path.startsWith("../"))
    .map((path) => path.replace(/^\.\//, ""));
};

describe("SUITE_PACKAGES", () => {
  for (const [pkg, suitePackage] of Object.entries(SUITE_PACKAGES)) {
    describe(pkg, () => {
      it("has a CI suite and an impacted suite", () => {
        expect(existsSync(join(ROOT, pkg, ".circleci", "test-suites.yml"))).toBe(true);
        expect(readSuites(pkg).map((suite) => suite.name)).toEqual([pkg, `${pkg}-impacted`]);
      });

      it("matches the package's test:ci flags and environment", () => {
        const command = testCiCommand(pkg);
        for (const arg of suitePackage.bunArgs) {
          expect(command).toContain(arg);
        }
        for (const [key, value] of Object.entries(suitePackage.env)) {
          expect(command).toContain(`${key}=${value}`);
        }
        const flags = command
          .split(/\s+/)
          .filter((part) => /^--(timeout|max-concurrency|preload)/.test(part));
        for (const flag of flags) {
          expect(suitePackage.bunArgs.some((arg) => arg.startsWith(flag.split("=")[0]))).toBe(true);
        }
      });

      it("keeps flags out of the suite commands", () => {
        for (const suite of readSuites(pkg)) {
          expect(`${suite.run} ${suite.analysis ?? ""}`).not.toContain("--bun-arg");
        }
      });

      it("runs every test on the impacted suite when a preload or config changes", () => {
        const impacted = readSuites(pkg).find((suite) => suite.name === `${pkg}-impacted`);
        const paths = impacted?.options?.["full-test-run-paths"] ?? [];
        for (const path of [
          "bunfig.toml",
          "package.json",
          "tsconfig.json",
          ...packagePreloads(pkg),
        ]) {
          expect(paths).toContain(path);
        }
      });
    });
  }
});
