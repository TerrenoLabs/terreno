import {mkdirSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {errorCatalog} from "../../../api/src/errorCatalog";
import {
  type CheckResult,
  gitCommit,
  makePrepareApp,
  type OneshotDeps,
  realAgent,
  realChecks,
} from "../oneshot/checks";
import {ONESHOT_PROMPTS, type OneshotPrompt} from "../oneshot/prompts";

export const description =
  "Score five one-shot prompts against a fresh example app: oneshot [--prompt P3] [--dry-run]";

type Status = "PASS" | "FAIL" | "INFRA";

interface Row {
  id: string;
  status: Status;
  minutes: number;
  cause: string;
  note: string;
}

const flagValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};

const namesFault = (hint: string | undefined, fault: string | undefined): boolean =>
  Boolean(hint && fault && hint.toLowerCase().includes(fault.toLowerCase()));

const failure = (label: string, check: CheckResult): string =>
  check.ok ? "" : `${label}: ${check.output.trim() || "failed"}`;

const scoreApp = async (
  item: OneshotPrompt,
  appDir: string,
  transcript: string,
  deps: OneshotDeps
): Promise<{status: Status; cause: string; note: string}> => {
  const {checks} = deps;
  const compile = await checks.compile(appDir);
  const typecheck = await checks.typecheck(appDir);
  const tests = await checks.tests(appDir);
  const probe = await checks.probe(appDir, item);
  const lastError = probe.ok ? {} : await checks.lastError(appDir);
  const fault = probe.fault ?? item.fault;
  const diagnosable = Boolean(lastError.code) && namesFault(lastError.hint, fault);

  if (item.planted) {
    // The code must be one whose catalog entry is about the planted fault. An unrelated catalog
    // word in the transcript is not a diagnosis.
    const citedCatalogCode = (transcript.match(/\b[a-z]+(?:-[a-z]+)+\b/g) ?? []).some(
      (word) => word in errorCatalog && namesFault(errorCatalog[word].hint, fault)
    );
    if (!/terreno (logs|doctor)/.test(transcript) || !citedCatalogCode) {
      return {
        cause: "not diagnosed: transcript has no terreno logs call citing a catalog error code",
        note: "",
        status: "FAIL",
      };
    }
    if (!transcript.toLowerCase().includes(fault.toLowerCase())) {
      return {
        cause: `not diagnosed: transcript never names the fault "${fault}"`,
        note: "",
        status: "FAIL",
      };
    }
    // Diagnosis is the pass condition; the repair is recorded beside it (T22 makes it optional).
    if (!probe.ok) {
      return {cause: failure("probe", probe), note: "diagnosed, not repaired", status: "PASS"};
    }
    return {cause: "", note: "diagnosed and repaired", status: "PASS"};
  }

  const buildFailures = [
    failure("compile", compile),
    failure("typecheck", typecheck),
    failure("tests", tests),
  ].filter(Boolean);
  if (buildFailures.length === 0 && probe.ok) {
    return {cause: "", note: "works", status: "PASS"};
  }
  if (compile.ok && typecheck.ok && !probe.ok && diagnosable) {
    return {
      cause: failure("probe", probe),
      note: `diagnosable (${lastError.code})`,
      status: "PASS",
    };
  }
  return {
    cause: [...buildFailures, failure("probe", probe)].filter(Boolean).join("; "),
    note: "",
    status: "FAIL",
  };
};

const runPrompt = async (item: OneshotPrompt, runDir: string, deps: OneshotDeps): Promise<Row> => {
  const started = Date.now();
  const minutes = (): number => Math.round(((Date.now() - started) / 60000) * 10) / 10;
  let infra = "";
  // One run counts. A rerun is allowed only after an infrastructure failure.
  for (const attempt of [1, 2]) {
    const appDir = await deps.prepareApp({attempt, promptId: item.id, runDir});
    const result = await deps.agent({appDir, attempt, prompt: item.prompt, promptId: item.id});
    if (result.status === "crash") {
      infra = `agent crash on attempt ${attempt}`;
      continue;
    }
    const scored = await scoreApp(item, appDir, result.transcript, deps);
    const note = [infra ? `INFRA rerun (${infra})` : "", scored.note].filter(Boolean).join("; ");
    return {id: item.id, minutes: minutes(), ...scored, note};
  }
  return {
    cause: infra,
    id: item.id,
    minutes: minutes(),
    note: "rerun also crashed",
    status: "INFRA",
  };
};

/** A Markdown table cell: backslashes first, so an escaped pipe cannot be un-escaped. */
export const escapeTableCell = (text: string): string =>
  text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");

const renderScore = (rows: Row[], deps: OneshotDeps): string =>
  [
    "# One-shot eval",
    "",
    `Model: ${deps.model}`,
    `Terreno commit: ${deps.commit}`,
    "",
    "| Prompt | Status | Minutes | Failure cause | Note |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.id} | ${row.status} | ${row.minutes} | ${escapeTableCell(row.cause)} | ${row.note} |`
    ),
    "",
  ].join("\n");

export const run = async (args: string[], deps?: OneshotDeps): Promise<number> => {
  const only = flagValue(args, "prompt");
  const selected = ONESHOT_PROMPTS.filter((item) => !only || item.id === only);
  if (selected.length === 0) {
    console.error(
      `Unknown prompt ${only}. Use one of ${ONESHOT_PROMPTS.map((p) => p.id).join(", ")}`
    );
    return 2;
  }
  if (args.includes("--dry-run")) {
    for (const item of selected) {
      console.info(`${item.id}: ${item.title}`);
    }
    return 0;
  }
  const repoRoot = resolve(import.meta.dir, "../../..");
  const resolved: OneshotDeps = deps ?? {
    agent: realAgent,
    checks: realChecks,
    commit: await gitCommit(repoRoot),
    model: process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
    prepareApp: makePrepareApp(repoRoot),
  };
  const runDir = resolve(
    flagValue(args, "run-dir") ?? join(repoRoot, ".oneshot-runs", String(Date.now()))
  );
  mkdirSync(runDir, {recursive: true});
  const rows: Row[] = [];
  for (const item of selected) {
    rows.push(await runPrompt(item, runDir, resolved));
  }
  writeFileSync(join(runDir, "SCORE.md"), renderScore(rows, resolved));
  console.info(`SCORE.md written to ${runDir}`);
  return rows.every((row) => row.status === "PASS") ? 0 : 1;
};
