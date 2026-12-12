import {afterEach, beforeEach, describe, expect, it} from "bun:test";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";

import {commandHelp, HELP_TEXT} from "./help";
import type {CliIo} from "./io";
import {runCli} from "./runCli";

const BUILD_APP = `import {TerrenoApp} from "@terreno/api";
// terreno:router-imports
import {userRouter} from "./api/users";

export const buildApp = () =>
  new TerrenoApp({})
    .register(userRouter)
    // terreno:routers
    ;
`;
const TABS = `export default function Layout() {
  return (
    <Tabs>
      {/* terreno:tabs */}
      <Tabs.Screen name="profile" />
    </Tabs>
  );
}
`;
const PLUGINS = "export const addDefaultPlugins = () => undefined;\n";

const stubFetch = (
  handler: (...args: Parameters<typeof fetch>) => Promise<Response>
): typeof fetch => Object.assign(handler, {preconnect: (): void => {}});

const createIo = (
  cwd: string,
  backendUp = false
): CliIo & {stderrLines: string[]; stdoutLines: string[]} => {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  return {
    cwd,
    env: {},
    fetch: stubFetch(async () => {
      if (!backendUp) {
        throw new Error("connect ECONNREFUSED");
      }
      return new Response("{}", {status: 200});
    }),
    stderr: (line: string) => {
      stderrLines.push(line);
    },
    stderrLines,
    stdout: (line: string) => {
      stdoutLines.push(line);
    },
    stdoutLines,
  };
};

const writeProject = async (root: string, withMarkers = true): Promise<void> => {
  const files: Record<string, string> = {
    "backend/src/buildApp.ts": withMarkers ? BUILD_APP : "export const buildApp = () => null;\n",
    "backend/src/models/modelPlugins.ts": PLUGINS,
    "frontend/app/(tabs)/_layout.tsx": withMarkers ? TABS : "export default () => null;\n",
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), {recursive: true});
    await writeFile(join(root, path), content);
  }
};

const BASE = [
  "generate",
  "resource",
  "Note",
  "--field",
  "title:String:required",
  "--field",
  "done:Boolean",
];

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "terreno-resource-"));
  await writeProject(root);
});

afterEach(async () => {
  await rm(root, {force: true, recursive: true});
});

describe("terreno generate resource", () => {
  it("writes every planned file and edit", async () => {
    const io = createIo(root);
    expect(await runCli([...BASE, "--skip", "sdk"], io)).toBe(0);
    const out = io.stdoutLines.join("\n");
    for (const line of [
      "create backend/src/models/note.ts",
      "create backend/src/api/notes.ts",
      "create backend/src/api/notes.test.ts",
      "create frontend/app/(tabs)/notes.tsx",
      "edit backend/src/buildApp.ts",
    ]) {
      expect(out).toContain(line);
    }
    expect(existsSync(join(root, "backend/src/models/note.ts"))).toBe(true);
    expect(existsSync(join(root, "backend/src/api/notes.ts"))).toBe(true);
    expect(existsSync(join(root, "backend/src/api/notes.test.ts"))).toBe(true);
    expect(existsSync(join(root, "frontend/app/(tabs)/notes.tsx"))).toBe(true);
    expect(await readFile(join(root, "backend/src/buildApp.ts"), "utf8")).toContain(
      ".register(noteRouter)"
    );
    expect(out).toContain("Next: bun run dev");
  });

  it("reports everything up to date on a second run and changes no file", async () => {
    expect(await runCli([...BASE, "--skip", "sdk"], createIo(root))).toBe(0);
    const paths = [
      "backend/src/models/note.ts",
      "backend/src/api/notes.ts",
      "backend/src/buildApp.ts",
      "frontend/app/(tabs)/notes.tsx",
    ];
    const before = await Promise.all(paths.map((path) => stat(join(root, path))));
    const io = createIo(root);
    expect(await runCli([...BASE, "--skip", "sdk"], io)).toBe(0);
    const entryLines = io.stdoutLines
      .join("\n")
      .split("\n")
      .filter((line) => /^(create|edit|skip|conflict) /.test(line));
    expect(entryLines.length).toBeGreaterThan(0);
    for (const line of entryLines) {
      expect(line.startsWith("skip")).toBe(true);
    }
    const after = await Promise.all(paths.map((path) => stat(join(root, path))));
    after.forEach((info, index) => {
      expect(info.mtimeMs).toBe(before[index].mtimeMs);
    });
  });

  it("writes nothing on --dry-run", async () => {
    const io = createIo(root);
    expect(await runCli([...BASE, "--dry-run"], io)).toBe(0);
    expect(io.stdoutLines[io.stdoutLines.length - 1]).toBe("Dry run: nothing written.");
    expect(existsSync(join(root, "backend/src/models/note.ts"))).toBe(false);
    expect(existsSync(join(root, "frontend/app/(tabs)/notes.tsx"))).toBe(false);
    expect(await readFile(join(root, "backend/src/buildApp.ts"), "utf8")).toBe(BUILD_APP);
  });

  it("prints the plan as JSON on --dry-run --json", async () => {
    const io = createIo(root);
    expect(await runCli([...BASE, "--dry-run", "--json"], io)).toBe(0);
    const body = JSON.parse(io.stdoutLines.join("\n"));
    expect(body.applied).toBe(false);
    expect(body.plan.entries.length).toBeGreaterThanOrEqual(7);
    expect(body.plan.resource.collection).toBe("notes");
  });

  it("refuses to overwrite a differing file and writes nothing", async () => {
    await mkdir(join(root, "backend/src/models"), {recursive: true});
    await writeFile(join(root, "backend/src/models/note.ts"), "// mine\n");
    const io = createIo(root);
    expect(await runCli([...BASE, "--skip", "sdk"], io)).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("Refusing to overwrite 1 file(s)");
    expect(existsSync(join(root, "backend/src/api/notes.ts"))).toBe(false);
    expect(await readFile(join(root, "backend/src/models/note.ts"), "utf8")).toBe("// mine\n");
  });

  it("replaces a differing file with --force", async () => {
    await mkdir(join(root, "backend/src/models"), {recursive: true});
    await writeFile(join(root, "backend/src/models/note.ts"), "// mine\n");
    expect(await runCli([...BASE, "--skip", "sdk", "--force"], createIo(root))).toBe(0);
    expect(await readFile(join(root, "backend/src/models/note.ts"), "utf8")).not.toContain(
      "// mine"
    );
  });

  it("prints manual steps when the project has no markers", async () => {
    await writeProject(root, false);
    const io = createIo(root);
    expect(await runCli([...BASE, "--skip", "sdk"], io)).toBe(0);
    const out = io.stdoutLines.join("\n");
    expect(out).toContain("Manual steps:");
    expect(out).toContain(".register(noteRouter)");
  });

  it("prints plan warnings as a Warnings: block in text output", async () => {
    const io = createIo(root);
    expect(await runCli([...BASE, "--dry-run"], io)).toBe(0);
    const lines = io.stdoutLines.join("\n").split("\n");
    const index = lines.indexOf("Warnings:");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(lines[index + 1]).toMatch(/^\s+\S/);
    expect(lines[index + 1]).toContain("No test preload");
  });

  it("includes manual steps and warnings in --json", async () => {
    await writeProject(root, false);
    const io = createIo(root);
    expect(await runCli([...BASE, "--dry-run", "--json"], io)).toBe(0);
    const body = JSON.parse(io.stdoutLines.join("\n"));
    expect(body.plan.entries.some((entry: {action: string}) => entry.action === "manual")).toBe(
      true
    );
    expect(Array.isArray(body.plan.warnings)).toBe(true);
  });

  it("rejects a name that is not PascalCase", async () => {
    const io = createIo(root);
    expect(await runCli(["generate", "resource", "note", "--field", "title:String"], io)).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("PascalCase");
  });

  it("requires at least one field", async () => {
    const io = createIo(root);
    expect(await runCli(["generate", "resource", "Note"], io)).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("Pass at least one field");
  });

  it("honours --backend and --frontend directories", async () => {
    const other = await mkdtemp(join(tmpdir(), "terreno-resource-dirs-"));
    try {
      await mkdir(join(other, "api/src/models"), {recursive: true});
      await mkdir(join(other, "web/app/(tabs)"), {recursive: true});
      await writeFile(join(other, "api/src/models/modelPlugins.ts"), PLUGINS);
      await writeFile(join(other, "api/src/buildApp.ts"), BUILD_APP);
      await writeFile(join(other, "web/app/(tabs)/_layout.tsx"), TABS);
      const io = createIo(other);
      expect(
        await runCli([...BASE, "--skip", "sdk", "--backend", "api", "--frontend", "web"], io)
      ).toBe(0);
      expect(existsSync(join(other, "api/src/models/note.ts"))).toBe(true);
      expect(existsSync(join(other, "web/app/(tabs)/notes.tsx"))).toBe(true);
    } finally {
      await rm(other, {force: true, recursive: true});
    }
  });

  it("writes the files, names both SDK commands and exits 0 when no backend answers", async () => {
    const io = createIo(root, false);
    expect(await runCli(BASE, io)).toBe(0);
    expect(existsSync(join(root, "backend/src/models/note.ts"))).toBe(true);
    const out = io.stdoutLines.join("\n");
    expect(out).toContain("bun run sdk");
    expect(out).toContain("bun run sync-sdk");
  });

  it("exits 1 with a recovery message when SDK generation fails", async () => {
    await writeFile(
      join(root, "frontend/package.json"),
      JSON.stringify({name: "fe", scripts: {sdk: "exit 1", "sync-sdk": "exit 1"}})
    );
    const io = createIo(root, true);
    expect(await runCli(BASE, io)).toBe(1);
    expect(io.stderrLines.join("\n")).toContain("Files written. SDK generation failed:");
    expect(existsSync(join(root, "backend/src/models/note.ts"))).toBe(true);
  });

  it("lists resource in generate help", () => {
    expect(commandHelp("generate")).toContain("resource");
    expect(HELP_TEXT).toContain("generate resource");
  });
});
