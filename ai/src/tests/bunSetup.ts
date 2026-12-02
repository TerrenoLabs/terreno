import {registerBackendPreload} from "@terreno/test";

// Guard so a test file may import this module (to run from the repo root, where
// ai/bunfig.toml's preload is not applied) without double-registering when the
// preload also runs.
const registrationKey = Symbol.for("terreno.ai.bunSetup");
const globalRegistry = globalThis as unknown as Record<symbol, boolean | undefined>;

if (!globalRegistry[registrationKey]) {
  globalRegistry[registrationKey] = true;
  // A single-node replica set: the durable harness commits checkpoints and audit spans
  // in Mongo transactions, which standalone servers reject. `TERRENO_TEST_MONGODB_URI`
  // still overrides the in-memory server (it must point at a replica set).
  registerBackendPreload({
    connectMongoInBeforeAll: true,
    mongo: {baseDatabaseName: "terreno-ai-test", useReplSet: true},
    testEnv: {
      tokenIssuer: "terreno-ai.test",
    },
  });
}
