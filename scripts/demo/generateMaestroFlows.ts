#!/usr/bin/env bun
/**
 * `bun run demo:maestro:generate [--check]`
 *
 * Writes one Maestro flow per stable demo story (except stories with an `androidExcludeReason`)
 * into `.maestro/flows/demo/generated/<Component>/` plus `manifest.json` for
 * `bun run demo:android-checks`, and deletes flows of removed stories. The registered catalog only
 * loads under the Bun test runner, so this runs `demo/generatedMaestroFlows.test.ts` with
 * MAESTRO_FLOWS_WRITE=1. `--check` fails on drift instead of writing.
 */
import {spawnSync} from "node:child_process";
import {join} from "node:path";

import {REPO_ROOT} from "./demoWebServer.ts";
import {parseGenerateArgs} from "./maestroFlows.ts";

const main = (): number => {
  const {check} = parseGenerateArgs(process.argv.slice(2));
  const env: Record<string, string | undefined> = {...process.env};
  delete env.MAESTRO_FLOWS_WRITE;
  if (!check) {
    env.MAESTRO_FLOWS_WRITE = "1";
  }
  const result = spawnSync("bun", ["test", "generatedMaestroFlows.test.ts"], {
    cwd: join(REPO_ROOT, "demo"),
    env,
    stdio: "inherit",
  });
  return result.status ?? 1;
};

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
