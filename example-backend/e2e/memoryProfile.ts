import {heapStats} from "bun:jsc";
import assert from "node:assert/strict";
import {createServer} from "node:http";

const sample = (phase: string): void => {
  const {rss, heapUsed, external} = process.memoryUsage();
  console.info(
    "MEMORY",
    JSON.stringify({external, heapUsed, objects: heapStats().objectCount, phase, rss})
  );
};

const createReadFunction = async (mongoUri: string): Promise<ReturnType<typeof createServer>> => {
  const {modelRouter} = process.argv.includes("--root")
    ? await import("@terreno/api")
    : await import("@terreno/api/modelRouter");
  sample("modelRouter");
  const {default: express} = await import("express");
  const {default: mongoose} = await import("mongoose");
  await mongoose.connect(mongoUri);
  const Probe = mongoose.model("MemoryProbe", new mongoose.Schema({label: String}));
  const app = express();
  app.use(
    "/probe",
    modelRouter(Probe, {
      allowAnonymous: true,
      permissions: {create: [], delete: [], list: [() => true], read: [], update: []},
    })
  );
  return createServer(app);
};

const createBackend = async (): Promise<ReturnType<typeof createServer>> => {
  await import("../src/instrument");
  sample("instrument");
  const {start} = await import("../src/server");
  sample("imports");
  const server = createServer();
  await start(false, server);
  return server;
};

const profile = async (): Promise<void> => {
  if (!process.env.MONGO_URI?.startsWith("mongodb://127.0.0.1:")) {
    assert.fail("Use a disposable local replica set at mongodb://127.0.0.1:PORT/DATABASE");
  }
  const batches = Number(process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? 0);
  if (!Number.isSafeInteger(batches) || batches < 0) {
    assert.fail("Expected a non-negative count of 100-request batches");
  }
  sample("runtime");
  const isFunction = process.argv.includes("--function");
  const server = isFunction
    ? await createReadFunction(process.env.MONGO_URI)
    : await createBackend();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    assert.fail("Missing local port");
  }
  const request = async (): Promise<void> => {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/${isFunction ? "probe" : "health"}`
    );
    await response.arrayBuffer();
    if (!response.ok) {
      assert.fail(`Request returned ${response.status}`);
    }
  };
  await request();
  sample("ready");

  for (let batch = 0; batch <= batches; batch++) {
    if (batch > 0) {
      for (let i = 0; i < 100; i++) {
        await request();
      }
    }
    await Bun.sleep(250);
    Bun.gc(true);
    sample(`gc-${batch * 100}`);
  }
};
await profile();
process.exit(0);
