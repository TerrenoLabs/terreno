/**
 * Real-process smoke for create-terreno-app. Run `bun e2e/smoke.ts` after `bun run compile`.
 *
 * Runs the compiled `create-terreno-app` binary with `--yes --no-install` in an empty temp directory, with
 * stdin at end-of-input, so it must finish on its flags alone. It checks that every package the
 * generated backend imports is declared in its `package.json`. Then it links the backend's
 * `node_modules` to the monorepo's, so every `@terreno/*` dependency resolves to its workspace
 * package and nothing is installed from the network, and runs the generated backend's own
 * `build` script (`bun build src/index.ts`). The bundle must hold modules from each workspace
 * package the backend depends on. Exits non-zero on the first failed check.
 */

import {createHash, randomBytes} from "node:crypto";
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync} from "node:fs";
import {builtinModules} from "node:module";
import {tmpdir} from "node:os";
import {dirname, join, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {freePort, runBin, smokeMongoUri, spawnUntilReady, stopSmokeMongo} from "@terreno/test";
import {Glob} from "bun";
import {isTestSource} from "./testSources";

const APP_NAME = "smoke-app";
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Real paths, so they compare equal to what the CLI's cwd and `realpathSync` report on macOS.
const REPO_ROOT = realpathSync(resolve(PACKAGE_DIR, ".."));
/** Bundling the backend with mongoose, Better Auth, and Sentry takes about 3 s idle. */
const BUILD_TIMEOUT_MS = 30000;

/** Generated files the backend build and the next steps depend on. */
const EXPECTED_FILES = [
  "backend/package.json",
  "backend/src/index.ts",
  "backend/src/server.ts",
  "frontend/package.json",
  "frontend/app/_layout.tsx",
  "README.md",
];

interface PackageJson {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  name?: string;
  scripts?: Record<string, string>;
  version?: string;
}

const readPackageJson = (path: string): PackageJson =>
  JSON.parse(readFileSync(path, "utf8")) as PackageJson;

/** The compiled CLI, found through the package's `bin` the way `bunx` finds it. */
const resolveBin = (): string => {
  const bin = readPackageJson(join(PACKAGE_DIR, "package.json")).bin?.["create-terreno-app"];
  if (!bin) {
    throw new Error("package.json has no create-terreno-app bin");
  }
  const binPath = join(PACKAGE_DIR, bin);
  if (!existsSync(binPath)) {
    throw new Error(`${bin} is missing; run \`bun run compile\` first`);
  }
  return binPath;
};

/** The package a bare import specifier names: `@scope/name` or `name`, without a subpath. */
const packageName = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

/**
 * Packages the backend's sources import at runtime (type-only imports are dropped) that its
 * `dependencies` do not declare. The linked monorepo `node_modules` would resolve them anyway,
 * so the build alone cannot catch them; a scaffolded app's `bun install` would not get them.
 */
const undeclaredImports = ({
  backendDir,
  dependencies,
}: {
  backendDir: string;
  dependencies: Record<string, string>;
}): string[] => {
  const transpiler = new Bun.Transpiler({loader: "ts"});
  const imported = new Set(
    Array.from(new Glob("src/**/*.ts").scanSync(backendDir))
      .filter((file) => !isTestSource(file))
      .flatMap((file) =>
        transpiler
          .scanImports(readFileSync(join(backendDir, file), "utf8"))
          .map(({path}) => path)
          .filter((path) => !path.startsWith(".") && !path.startsWith("node:"))
          .map(packageName)
      )
  );
  return [...imported].filter((name) => !builtinModules.includes(name) && !dependencies[name]);
};

/**
 * Source paths bun writes as `// <path>` comments above each bundled module, made absolute.
 * Other `// ` comments resolve to paths that match no package, so they need no filtering.
 */
const bundledModulePaths = ({backendDir, bundle}: {backendDir: string; bundle: string}): string[] =>
  bundle
    .split("\n")
    .filter((line) => line.startsWith("// "))
    .map((line) => resolve(backendDir, line.slice(3)));

const MCP_APP_NAME = "smoke-mcp";
const MCP_ADMIN_EMAIL = "smoke-admin@example.com";
const MCP_ADMIN_PASSWORD = "smoke-pass-123";
const MCP_USER_EMAIL = "smoke-user@example.com";
const MCP_USER_PASSWORD = "smoke-user-pass-123";
const MCP_BACKEND_READY_TIMEOUT_MS = 120000;
const MCP_SEED_TIMEOUT_MS = 60000;
const MCP_BETTER_AUTH_SECRET = "terreno-smoke-better-auth-secret-32";
const MCP_ADMIN_MODELS = [
  "MCP service tokens",
  "MCP OAuth clients",
  "MCP OAuth connections",
  "MCP request log",
  "MCP tools",
];

const expectStatus = async (res: Response, status: number, step: string): Promise<string> => {
  const body = await res.text();
  if (res.status !== status) {
    throw new Error(`${step}: expected ${status}, got ${res.status}: ${body}`);
  }
  return body;
};

const expectJson = async <T>(res: Response, status: number, step: string): Promise<T> =>
  JSON.parse(await expectStatus(res, status, step)) as T;

/** The `name=value` pairs of a response's cookies, ready for a `Cookie` header. */
const cookieHeader = (res: Response): string =>
  res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const signIn = async ({
  baseUrl,
  email,
  password,
}: {
  baseUrl: string;
  email: string;
  password: string;
}): Promise<string> => {
  const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
    body: JSON.stringify({email, password}),
    headers: {"Content-Type": "application/json", Origin: baseUrl},
    method: "POST",
  });
  await expectStatus(res, 200, `POST /api/auth/sign-in/email (${email})`);
  const cookie = cookieHeader(res);
  if (!cookie) {
    throw new Error(`POST /api/auth/sign-in/email (${email}): no session cookie`);
  }
  return cookie;
};

const signUp = ({baseUrl, email, password}: {baseUrl: string; email: string; password: string}) =>
  fetch(`${baseUrl}/api/auth/sign-up/email`, {
    body: JSON.stringify({email, name: "Smoke User", password}),
    headers: {"Content-Type": "application/json", Origin: baseUrl},
    method: "POST",
  });

const patchConfiguration = ({
  baseUrl,
  body,
  cookie,
}: {
  baseUrl: string;
  body: Record<string, unknown>;
  cookie: string;
}): Promise<Response> =>
  fetch(`${baseUrl}/configuration`, {
    body: JSON.stringify(body),
    headers: {"Content-Type": "application/json", Cookie: cookie, Origin: baseUrl},
    method: "PATCH",
  });

const mcpRequest = ({
  authorization,
  baseUrl,
  body,
}: {
  authorization?: string;
  baseUrl: string;
  body: Record<string, unknown>;
}): Promise<Response> =>
  fetch(`${baseUrl}/mcp`, {
    body: JSON.stringify({id: 1, jsonrpc: "2.0", ...body}),
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...(authorization ? {Authorization: authorization} : {}),
    },
    method: "POST",
  });

/** A tools/call reply is JSON or one SSE `data:` line, depending on the transport. */
const callWhoami = async ({baseUrl, token}: {baseUrl: string; token: string}): Promise<string> => {
  const res = await mcpRequest({
    authorization: `Bearer ${token}`,
    baseUrl,
    body: {method: "tools/call", params: {arguments: {}, name: "whoami"}},
  });
  const text = await expectStatus(res, 200, "POST /mcp tools/call whoami");
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const json = JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as {
    result?: {content?: {text?: string}[]};
  };
  return (json.result?.content ?? []).map((part) => part.text ?? "").join("\n");
};

const expectOAuthMetadata = async ({
  baseUrl,
  status,
  step,
}: {
  baseUrl: string;
  status: number;
  step: string;
}): Promise<void> => {
  await expectStatus(
    await fetch(`${baseUrl}/.well-known/oauth-authorization-server`),
    status,
    step
  );
};

const authorizeLocation = async ({
  baseUrl,
  clientId,
  cookie,
}: {
  baseUrl: string;
  clientId: string;
  cookie: string;
}): Promise<string> => {
  const challenge = createHash("sha256").update(randomBytes(32)).digest("base64url");
  const params = new URLSearchParams({
    client_id: clientId,
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: "http://127.0.0.1/cb",
    response_type: "code",
    state: "smoke",
  });
  const res = await fetch(`${baseUrl}/oauth/authorize?${params}`, {
    headers: {Cookie: cookie},
    redirect: "manual",
  });
  const location = res.headers.get("location");
  if (res.status < 300 || res.status >= 400 || !location) {
    throw new Error(
      `GET /oauth/authorize: expected a redirect, got ${res.status}: ${await res.text()}`
    );
  }
  return location;
};

/**
 * Generates a backend-only MCP server with `--mcp --yes`, boots it, and drives the console's
 * control path over HTTP: sign in, mint a service token, flip the OAuth, sign-up, and Claude
 * identity switches, and check each takes effect without a restart.
 */
const runMcp = async (): Promise<void> => {
  const parentDir = realpathSync(mkdtempSync(join(tmpdir(), "create-terreno-app-mcp-smoke-")));
  let backend: Awaited<ReturnType<typeof spawnUntilReady>> | undefined;

  try {
    const generated = await runBin({
      args: [MCP_APP_NAME, "--mcp", "--yes"],
      bin: resolveBin(),
      cwd: parentDir,
    });
    const appDir = join(parentDir, MCP_APP_NAME);
    if (generated.exitCode !== 0) {
      throw new Error(
        `create-terreno-app --mcp exited ${generated.exitCode}:\n${generated.stdout}${generated.stderr}`
      );
    }
    if (existsSync(join(appDir, "frontend"))) {
      throw new Error("`--mcp` wrote a frontend/ directory");
    }
    const backendDir = join(appDir, "backend");
    if (!existsSync(join(backendDir, "src/index.ts"))) {
      throw new Error("`--mcp` wrote no backend/src/index.ts");
    }
    console.info("✅ `--mcp --yes` writes a backend and no frontend/ directory");

    symlinkSync(join(REPO_ROOT, "node_modules"), join(backendDir, "node_modules"), "dir");
    const mongoUri = await smokeMongoUri({databaseName: "createTerrenoAppMcpSmoke"});
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = {
      BETTER_AUTH_SECRET: MCP_BETTER_AUTH_SECRET,
      MONGO_URI: mongoUri,
      PORT: String(port),
      PUBLIC_API_URL: baseUrl,
      SEED_ADMIN_EMAIL: MCP_ADMIN_EMAIL,
      SEED_ADMIN_PASSWORD: MCP_ADMIN_PASSWORD,
    };

    // Sign-up is closed by default, so the seed must create the admin without it.
    const seeded = await runBin({
      args: ["run", "seed"],
      bin: process.execPath,
      cwd: backendDir,
      env,
      timeoutMs: MCP_SEED_TIMEOUT_MS,
    });
    if (seeded.exitCode !== 0) {
      throw new Error(`bun run seed exited ${seeded.exitCode}:\n${seeded.stdout}${seeded.stderr}`);
    }
    console.info("✅ `bun run seed` creates the admin while sign-up is closed");

    backend = await spawnUntilReady({
      cmd: [process.execPath, "src/index.ts"],
      cwd: backendDir,
      env,
      stopGraceMs: 500,
      timeoutMs: MCP_BACKEND_READY_TIMEOUT_MS,
      url: `${baseUrl}/health`,
    });

    const health = await expectJson<{healthy?: boolean}>(
      await fetch(`${baseUrl}/health`),
      200,
      "GET /health"
    );
    if (health.healthy !== true) {
      throw new Error(`GET /health: expected healthy: true, got ${JSON.stringify(health)}`);
    }
    console.info("✅ The generated MCP backend boots and GET /health reports healthy: true");

    const consoleRes = await fetch(`${baseUrl}/console`);
    if (consoleRes.status === 503) {
      throw new Error(
        "GET /console: 503, the admin SPA has no server build. Run `bun run --cwd admin-spa build:web`."
      );
    }
    await expectStatus(consoleRes, 200, "GET /console");
    if (!consoleRes.headers.get("content-type")?.includes("text/html")) {
      throw new Error(
        `GET /console: expected text/html, got ${consoleRes.headers.get("content-type")}`
      );
    }
    console.info("✅ GET /console serves the admin console HTML");

    const anonymous = await mcpRequest({baseUrl, body: {method: "tools/list"}});
    await expectStatus(anonymous, 401, "POST /mcp tools/list without Authorization");
    if (!anonymous.headers.get("www-authenticate")?.startsWith("Bearer resource_metadata=")) {
      throw new Error(
        `POST /mcp without Authorization: expected a Bearer resource_metadata challenge, got ${anonymous.headers.get("www-authenticate")}`
      );
    }
    console.info("✅ Anonymous POST /mcp is refused with an OAuth challenge");

    const adminCookie = await signIn({
      baseUrl,
      email: MCP_ADMIN_EMAIL,
      password: MCP_ADMIN_PASSWORD,
    });
    console.info("✅ The seeded admin signs in and gets a session cookie");

    const config = await expectJson<{data?: {displayName?: string}[]; models?: unknown}>(
      await fetch(`${baseUrl}/admin/config`, {headers: {Cookie: adminCookie}}),
      200,
      "GET /admin/config"
    );
    const configText = JSON.stringify(config);
    const missingModels = MCP_ADMIN_MODELS.filter((name) => !configText.includes(`"${name}"`));
    if (missingModels.length > 0) {
      throw new Error(`GET /admin/config is missing models: ${missingModels.join(", ")}`);
    }
    console.info("✅ GET /admin/config lists the MCP models");

    const created = await expectJson<{data?: {token?: string}}>(
      await fetch(`${baseUrl}/mcp/service-tokens/create`, {
        body: JSON.stringify({name: "smoke"}),
        headers: {"Content-Type": "application/json", Cookie: adminCookie, Origin: baseUrl},
        method: "POST",
      }),
      200,
      "POST /mcp/service-tokens/create"
    );
    const serviceToken = created.data?.token ?? "";
    if (!/^mcp_[0-9a-f]{64}$/.test(serviceToken)) {
      throw new Error(
        `Service token has an unexpected shape: ${serviceToken ? "wrong format" : "missing"}`
      );
    }
    const whoami = await callWhoami({baseUrl, token: serviceToken});
    if (!whoami.includes(MCP_ADMIN_EMAIL)) {
      throw new Error(`whoami: expected ${MCP_ADMIN_EMAIL}, got ${whoami}`);
    }
    console.info("✅ An admin-minted service token calls whoami over /mcp");

    await expectOAuthMetadata({baseUrl, status: 200, step: "GET oauth metadata (OAuth on)"});
    await expectStatus(
      await patchConfiguration({baseUrl, body: {mcp: {oauthEnabled: false}}, cookie: adminCookie}),
      200,
      "PATCH /configuration oauthEnabled false"
    );
    await expectOAuthMetadata({baseUrl, status: 404, step: "GET oauth metadata (OAuth off)"});
    const plain = await mcpRequest({baseUrl, body: {method: "tools/list"}});
    await expectStatus(plain, 401, "POST /mcp without Authorization (OAuth off)");
    if (plain.headers.get("www-authenticate")) {
      throw new Error(
        `POST /mcp (OAuth off): expected no www-authenticate, got ${plain.headers.get("www-authenticate")}`
      );
    }
    if (!(await callWhoami({baseUrl, token: serviceToken})).includes(MCP_ADMIN_EMAIL)) {
      throw new Error("The service token stopped working when OAuth was turned off");
    }
    await expectStatus(
      await patchConfiguration({baseUrl, body: {mcp: {oauthEnabled: true}}, cookie: adminCookie}),
      200,
      "PATCH /configuration oauthEnabled true"
    );
    await expectOAuthMetadata({baseUrl, status: 200, step: "GET oauth metadata (OAuth back on)"});
    console.info(
      "✅ The OAuth switch turns OAuth off and on without a restart; service tokens keep working"
    );

    const closed = await signUp({baseUrl, email: MCP_USER_EMAIL, password: MCP_USER_PASSWORD});
    const closedBody = await expectStatus(closed, 400, "POST /api/auth/sign-up/email (closed)");
    if (!closedBody.includes("SIGN_UP_DISABLED")) {
      throw new Error(`Closed sign-up: expected SIGN_UP_DISABLED, got ${closedBody}`);
    }
    await expectStatus(
      await patchConfiguration({baseUrl, body: {auth: {signUpOpen: true}}, cookie: adminCookie}),
      200,
      "PATCH /configuration signUpOpen true"
    );
    await expectStatus(
      await signUp({baseUrl, email: MCP_USER_EMAIL, password: MCP_USER_PASSWORD}),
      200,
      "POST /api/auth/sign-up/email (open)"
    );
    console.info("✅ Sign-up is refused until `auth.signUpOpen` is set, then succeeds");

    const userCookie = await signIn({
      baseUrl,
      email: MCP_USER_EMAIL,
      password: MCP_USER_PASSWORD,
    });
    await expectStatus(
      await patchConfiguration({baseUrl, body: {mcp: {oauthEnabled: false}}, cookie: userCookie}),
      403,
      "PATCH /configuration as a non-admin"
    );
    await expectOAuthMetadata({
      baseUrl,
      status: 200,
      step: "GET oauth metadata after non-admin PATCH",
    });
    console.info("✅ A non-admin cannot change the switches");

    const registered = await expectJson<{client_id?: string}>(
      await fetch(`${baseUrl}/oauth/register`, {
        body: JSON.stringify({
          client_name: "smoke client",
          grant_types: ["authorization_code"],
          redirect_uris: ["http://127.0.0.1/cb"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        headers: {"Content-Type": "application/json"},
        method: "POST",
      }),
      201,
      "POST /oauth/register"
    );
    const clientId = registered.client_id ?? "";
    if (!clientId) {
      throw new Error("POST /oauth/register returned no client_id");
    }
    const before = await authorizeLocation({baseUrl, clientId, cookie: adminCookie});
    if (!before.includes("/console/oauth/consent")) {
      throw new Error(`authorize (identity off): expected the console consent page, got ${before}`);
    }
    await expectStatus(
      await patchConfiguration({
        baseUrl,
        body: {mcp: {claudeIdentityEnabled: true}},
        cookie: adminCookie,
      }),
      200,
      "PATCH /configuration claudeIdentityEnabled true"
    );
    const after = await authorizeLocation({baseUrl, clientId, cookie: adminCookie});
    if (!after.includes("/oauth/consent/") || after.includes("/console/")) {
      throw new Error(`authorize (identity on): expected the built-in consent page, got ${after}`);
    }
    console.info("✅ The Claude identity switch moves consent to the built-in page");
  } catch (error: unknown) {
    if (backend) {
      console.error(`--- generated MCP backend output ---\n${backend.output()}`);
    }
    throw error;
  } finally {
    await backend?.stop();
    await stopSmokeMongo();
    rmSync(parentDir, {force: true, recursive: true});
  }
};

/** The compiled `terreno` CLI, built by `bun run compile` in the cli package. */
const CLI_BIN = join(REPO_ROOT, "cli", "dist", "bin.js");

/**
 * Runs `terreno generate resource Note --dry-run --json` in a scaffolded app. A fresh scaffold must
 * plan only `create` and `edit` entries and no warnings; a `manual` or `conflict` entry means the
 * template drifted from what the generator edits.
 */
const assertResourcePlanIsClean = async ({
  appDir,
  label,
}: {
  appDir: string;
  label: string;
}): Promise<void> => {
  if (!existsSync(CLI_BIN)) {
    throw new Error(`${CLI_BIN} is missing; run \`bun run compile\` first`);
  }
  const planned = await runBin({
    args: [
      CLI_BIN,
      "generate",
      "resource",
      "Note",
      "--field",
      "title:String:required",
      "--dry-run",
      "--json",
    ],
    bin: process.execPath,
    cwd: appDir,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  if (planned.exitCode !== 0) {
    throw new Error(
      `generate resource --dry-run (${label}) exited ${planned.exitCode}:\n${planned.stdout}${planned.stderr}`
    );
  }
  const {plan} = JSON.parse(planned.stdout) as {
    plan: {entries: {action: string; path?: string}[]; warnings: string[]};
  };
  const unexpected = plan.entries.filter(
    (entry) => entry.action !== "create" && entry.action !== "edit"
  );
  if (unexpected.length > 0 || plan.warnings.length > 0) {
    throw new Error(
      `The ${label} scaffold's resource plan has unexpected entries or warnings: ${JSON.stringify({unexpected, warnings: plan.warnings})}`
    );
  }
  console.info(
    `✅ \`terreno generate resource Note --dry-run\` plans only create and edit entries in the ${label} scaffold`
  );
};

/** Generates an app with the compiled CLI and builds its backend against the workspace. */
const run = async (): Promise<void> => {
  const startedAt = performance.now();
  const parentDir = realpathSync(mkdtempSync(join(tmpdir(), "create-terreno-app-smoke-")));

  try {
    const generated = await runBin({
      args: [APP_NAME, "--yes", "--no-install"],
      bin: resolveBin(),
      cwd: parentDir,
    });
    const appDir = join(parentDir, APP_NAME);
    if (generated.exitCode !== 0) {
      throw new Error(
        `create-terreno-app exited ${generated.exitCode}:\n${generated.stdout}${generated.stderr}`
      );
    }
    if (!generated.stdout.includes(`Created ${appDir}`)) {
      throw new Error(`create-terreno-app did not report ${appDir}:\n${generated.stdout}`);
    }
    const missing = EXPECTED_FILES.filter((file) => !existsSync(join(appDir, file)));
    if (missing.length > 0) {
      throw new Error(`Generated app is missing: ${missing.join(", ")}`);
    }
    console.info("✅ The compiled CLI generates an app with `--yes` and no prompts");
    await assertResourcePlanIsClean({appDir, label: "full"});

    const minimalName = `${APP_NAME}-minimal`;
    const minimalGenerated = await runBin({
      args: [minimalName, "--yes", "--no-install", "--minimal"],
      bin: resolveBin(),
      cwd: parentDir,
    });
    if (minimalGenerated.exitCode !== 0) {
      throw new Error(
        `create-terreno-app --minimal exited ${minimalGenerated.exitCode}:\n${minimalGenerated.stdout}${minimalGenerated.stderr}`
      );
    }
    await assertResourcePlanIsClean({appDir: join(parentDir, minimalName), label: "--minimal"});

    const backendDir = join(appDir, "backend");
    const backendPackage = readPackageJson(join(backendDir, "package.json"));
    if (backendPackage.name !== `@${APP_NAME}/backend` || !backendPackage.scripts?.build) {
      throw new Error(`Unexpected backend package.json: ${JSON.stringify(backendPackage)}`);
    }
    const dependencies = backendPackage.dependencies ?? {};
    const undeclared = undeclaredImports({backendDir, dependencies});
    if (undeclared.length > 0) {
      throw new Error(`Backend imports packages its package.json does not declare: ${undeclared}`);
    }
    console.info("✅ Every package the generated backend imports is in its dependencies");

    const legacyHits = Array.from(new Glob("**/*.{ts,tsx,json}").scanSync({cwd: appDir}))
      .filter((file) => !file.includes("node_modules"))
      .filter((file) => {
        const text = readFileSync(join(appDir, file), "utf8");
        return /as\s+unknown\s+as/.test(text) || text.includes("passport-local-mongoose");
      });
    if (legacyHits.length > 0) {
      throw new Error(
        `Generated tree has \`as unknown as\` or passport-local-mongoose in: ${legacyHits.join(", ")}`
      );
    }
    const envText = readFileSync(join(backendDir, ".env"), "utf8");
    if (/^(TOKEN_SECRET|TOKEN_ISSUER|REFRESH_TOKEN_SECRET|SESSION_SECRET)=/m.test(envText)) {
      throw new Error("Generated backend/.env sets legacy JWT or session secrets");
    }
    console.info("✅ The generated tree has no user casts, no passport, and no legacy secrets");

    symlinkSync(join(REPO_ROOT, "node_modules"), join(backendDir, "node_modules"), "dir");
    const workspaceDeps = Object.keys(dependencies)
      .filter((name) => name.startsWith("@terreno/"))
      .map((name) => {
        const dir = realpathSync(join(backendDir, "node_modules", name));
        const {version} = readPackageJson(join(dir, "package.json"));
        return {dir, name, range: dependencies[name], version};
      });
    // A hoisted registry copy lives under node_modules; a workspace package does not.
    const notWorkspace = workspaceDeps.filter(
      ({dir, range, version}) =>
        !dir.startsWith(`${REPO_ROOT}${sep}`) ||
        dir.includes(`${sep}node_modules${sep}`) ||
        !version ||
        !Bun.semver.satisfies(version, range)
    );
    if (workspaceDeps.length === 0 || notWorkspace.length > 0) {
      throw new Error(
        `Backend @terreno deps must resolve to workspace packages in their declared range: ${JSON.stringify(workspaceDeps)}`
      );
    }
    console.info(
      `✅ The backend's ${workspaceDeps.map(({name}) => name).join(", ")} resolve to workspace packages in their declared range`
    );

    const built = await runBin({
      args: ["run", "build"],
      bin: process.execPath,
      cwd: backendDir,
      timeoutMs: BUILD_TIMEOUT_MS,
    });
    const bundlePath = join(backendDir, "dist", "index.js");
    if (built.exitCode !== 0 || !existsSync(bundlePath)) {
      throw new Error(`Backend build exited ${built.exitCode}:\n${built.stdout}${built.stderr}`);
    }
    const modulePaths = bundledModulePaths({
      backendDir,
      bundle: readFileSync(bundlePath, "utf8"),
    });
    const notBundled = workspaceDeps.filter(
      ({dir}) => !modulePaths.some((path) => path.startsWith(join(dir, "dist") + sep))
    );
    if (notBundled.length > 0) {
      throw new Error(
        `Bundle holds no dist modules from: ${notBundled.map(({name}) => name).join(", ")}`
      );
    }
    console.info(
      `✅ The generated backend's \`bun run build\` bundles ${modulePaths.length} modules, including each workspace package's dist`
    );
  } finally {
    rmSync(parentDir, {force: true, recursive: true});
  }

  await runMcp();

  console.info(
    `create-terreno-app smoke passed in ${Math.round(performance.now() - startedAt)} ms`
  );
};

run().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
);
