/**
 * Real-process smoke for `terreno dev`. Run `bun e2e/devSmoke.ts` from the monorepo after
 * `bun run compile`.
 *
 * Runs the compiled `terreno dev --backend example-backend --no-web` twice against a free
 * loopback Mongo port and a temp `--data-dir`. Run one must reach `GET /health` on a free API port
 * (nothing may listen on 4000 because of it), accept a marker document through the driver, and exit
 * 0 on SIGINT with both ports closed. Run two must read the marker back from the same data dir.
 */
import {spawn} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import net from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {MongoClient} from "mongodb";

const PACKAGE_DIR = join(import.meta.dir, "..");
const REPO_DIR = join(PACKAGE_DIR, "..");
const BIN = join(PACKAGE_DIR, "dist", "bin.js");
const HEALTH_TIMEOUT_MS = 300_000;

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

const isListening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({host: "127.0.0.1", port});
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const fail = (message: string): never => {
  console.error(`❌ ${message}`);
  process.exit(1);
};

const waitFor = async (check: () => Promise<boolean>, label: string): Promise<void> => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await sleep(500);
  }
  fail(`Timed out waiting for ${label}`);
};

const healthy = async (port: number): Promise<boolean> => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    return response.ok;
  } catch {
    return false;
  }
};

const runDev = async ({
  apiPort,
  dataDir,
  mongoPort,
  work,
}: {
  apiPort: number;
  dataDir: string;
  mongoPort: number;
  work: (mongoUri: string) => Promise<void>;
}): Promise<{seeded: boolean}> => {
  const mongoUri = `mongodb://127.0.0.1:${mongoPort}/terreno-dev-smoke?replicaSet=rs0`;
  const child = spawn(
    "bun",
    [BIN, "dev", "--backend", "example-backend", "--no-web", "--data-dir", dataDir],
    {
      cwd: REPO_DIR,
      env: {
        ...process.env,
        MONGO_URI: mongoUri,
        PORT: String(apiPort),
        REFRESH_TOKEN_SECRET: "dev-smoke-refresh",
        SESSION_SECRET: "dev-smoke-session",
        TOKEN_ISSUER: "terreno-dev-smoke",
        TOKEN_SECRET: "dev-smoke-token",
      },
      stdio: ["ignore", "pipe", "inherit"],
    }
  );
  let seeded = false;
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    process.stdout.write(chunk);
    if (chunk.includes("[seed]")) {
      seeded = true;
    }
  });
  const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  await waitFor(() => healthy(apiPort), `/health on ${apiPort}`);
  if (await isListening(4000)) {
    fail("Something listens on 4000: the backend ignored PORT");
  }
  await work(mongoUri);
  child.kill("SIGINT");
  const code = await exited;
  if (code !== 0) {
    fail(`terreno dev exited ${code} after SIGINT`);
  }
  if ((await isListening(apiPort)) || (await isListening(mongoPort))) {
    fail("A port is still open after SIGINT");
  }
  return {seeded};
};

const main = async (): Promise<void> => {
  const dataDir = await mkdtemp(join(tmpdir(), "terreno-dev-smoke-"));
  const apiPort = await freePort();
  const mongoPort = await freePort();
  try {
    const first = await runDev({
      apiPort,
      dataDir,
      mongoPort,
      work: async (uri) => {
        const client = await MongoClient.connect(uri);
        await client.db("terreno-dev-smoke").collection("marker").insertOne({value: "one"});
        await client.close();
      },
    });
    if (!first.seeded) {
      fail("Run one printed no [seed] line: the managed database was not seeded");
    }
    console.info("✅ run one: healthy on the free port, marker written, SIGINT closed the ports");
    let found = false;
    const second = await runDev({
      apiPort,
      dataDir,
      mongoPort,
      work: async (uri) => {
        const client = await MongoClient.connect(uri);
        found = Boolean(
          await client.db("terreno-dev-smoke").collection("marker").findOne({value: "one"})
        );
        await client.close();
      },
    });
    if (!found) {
      fail("The marker written in run one is missing in run two");
    }
    if (second.seeded) {
      fail("Run two printed a [seed] line: the seeded marker was ignored");
    }
    console.info("✅ run two: the marker survived in the data dir");
  } finally {
    await rm(dataDir, {force: true, recursive: true});
  }
};

await main();
