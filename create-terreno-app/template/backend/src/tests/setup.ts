import {afterEach} from "bun:test";
import {registerSimpleMongoPreload} from "@terreno/test";
import mongoose from "mongoose";

process.env.TERRENO_TEST_USE_MEMORY_MONGO = "true";

const COLLECTION_WIPE_TIMEOUT_MS = 30_000;

registerSimpleMongoPreload({
  onBeforeEach: () => {
    process.env.AUTH_PROVIDER = "better-auth";
    process.env.BETTER_AUTH_SECRET = "terreno-template-test-better-auth-secret-32";
    process.env.BETTER_AUTH_URL = "http://localhost:4000";
  },
  testEnv: {tokenIssuer: "terreno-template.test"},
});

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
}, COLLECTION_WIPE_TIMEOUT_MS);
