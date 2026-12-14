import {heapStats} from "bun:jsc";

const mode = process.argv[2];
const {PORT, MONGO_URI, BETTER_AUTH_URL} = process.env;
if (!PORT || !MONGO_URI || !BETTER_AUTH_URL || !process.send) {
  throw new Error("Start via e2e/memory.ts");
}
if (mode === "todos") {
  const {createTodosFunction} = await import("../src/todosFunction");
  const app = await createTodosFunction({authOrigin: BETTER_AUTH_URL, mongoUri: MONGO_URI});
  await new Promise<void>((resolve, reject) => {
    app.listen(Number(PORT), "127.0.0.1", (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
} else {
  await import("../src/instrument");
  if (mode === "worker") {
    const {bootstrapJobsWorker} = await import("../src/jobs/bootstrapJobsWorker");
    await bootstrapJobsWorker();
  } else {
    const {start} = await import("../src/server");
    await start();
  }
}

// Check after measuring RSS so walking the module cache cannot inflate the startup sample.
const unusedImports = (): string[] => {
  const optional = [
    "@google-cloud/storage",
    "google-auth-library",
    "@google-cloud/secret-manager",
    "@ai-sdk/mcp",
    "@modelcontextprotocol/server",
    "ioredis",
    "@sentry/bun",
    "@sentry/node",
    "twilio",
    "pdf-lib",
  ];
  if (mode !== "api") {
    optional.push("@better-auth/passkey");
  }
  const files = Object.keys(require.cache);
  return optional.filter((name) => files.some((file) => file.includes(`/node_modules/${name}/`)));
};

const sample = (startup = false): void => {
  const {rss, heapUsed} = process.memoryUsage();
  process.send?.({
    heapUsed,
    objects: heapStats().objectCount,
    rss,
    unusedImports: startup ? unusedImports() : [],
  });
};
process.on("message", async (command) => {
  if (command === "jobs") {
    const {Job, getJobsService} = await import("@terreno/jobs");
    const ids = await Promise.all(
      Array.from(
        {length: 25},
        async () =>
          (
            await getJobsService().enqueue({
              name: "example/log-message",
              payload: {message: "memory probe"},
            })
          )._id
      )
    );
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await Job.countDocuments({_id: {$in: ids}, status: "completed"})) === ids.length) {
        break;
      }
      if (attempt === 299) {
        throw new Error("Worker did not complete all 25 jobs");
      }
      await Bun.sleep(100);
    }
  }
  if (command !== "startup") {
    await Bun.sleep(300);
    Bun.gc(true);
  }
  sample(command === "startup");
});
sample(mode === "worker");
