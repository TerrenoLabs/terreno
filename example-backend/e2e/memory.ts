import assert from "node:assert/strict";
import {freePort, smokeMongoUri, stopSmokeMongo} from "@terreno/test";
import {io} from "socket.io-client";

interface Sample {
  rss: number;
  heapUsed: number;
  objects: number;
  unusedImports: string[];
}
const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(1);
const report: string[] = [];
const runs = 3;
const jobBatches = process.argv.includes("--soak") ? 10 : 1;
const budget = 128 * 2 ** 20;
const env = {
  AUTH_PROVIDER: "better-auth",
  BETTER_AUTH_SECRET: "terreno-smoke-better-auth-secret-32",
  CLINIC_DEMO_MODEL: "true",
  HOME: process.env.HOME,
  JOBS_START_WORKER: "true",
  MONGO_DB_NAME: "",
  NODE_ENV: "development",
  PATH: process.env.PATH,
  REFRESH_TOKEN_SECRET: "memory-test-refresh",
  SEED_DEFAULTS: "false",
  SESSION_SECRET: "memory-test-session",
  TOKEN_ISSUER: "memory-test",
  TOKEN_SECRET: "memory-test-secret",
};

const launch = async (mode: "api" | "todos" | "worker", mongoUri: string, authOrigin?: string) => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const childEnv = {
    ...env,
    BETTER_AUTH_URL: authOrigin ?? url,
    MONGO_URI: mongoUri,
    PORT: String(port),
  };
  let pending = Promise.withResolvers<Sample>();
  // Keep the HTTP and socket clients out of the measured process.
  const child = Bun.spawn([process.execPath, "--no-env-file", "e2e/memoryProcess.ts", mode], {
    env: childEnv,
    ipc: (message: Sample) => pending.resolve(message),
    onExit: (_, code) => pending.reject(new Error(`${mode} exited (${code})`)),
    stderr: "inherit",
    stdout: "ignore",
  });
  const stop = async (): Promise<void> => {
    child.kill("SIGKILL");
    await child.exited;
  };
  const wait = async (): Promise<Sample> => {
    const timer = setTimeout(() => pending.reject(new Error(`${mode} timed out`)), 120000);
    try {
      const result = await pending.promise;
      assert.deepEqual(
        result.unusedImports,
        [],
        `${mode} loaded unused dependencies: ${result.unusedImports.join(", ")}`
      );
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  const sample = async (command = "gc"): Promise<Sample> => {
    pending = Promise.withResolvers<Sample>();
    child.send(command);
    return wait();
  };
  try {
    const initial = await wait();
    return {initial, sample, stop, url};
  } catch (error) {
    await stop();
    throw error;
  }
};

const request = async (
  url: string,
  token?: string,
  body?: object,
  expected = 200
): Promise<Response> => {
  const response = await fetch(url, {
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      "Content-Type": "application/json",
      ...(token ? {Authorization: `Bearer ${token}`} : {}),
    },
    method: body ? "POST" : "GET",
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, expected, `${url} returned ${response.status}`);
  return response;
};
const connect = async (url: string, token: string): Promise<void> => {
  const socket = io(url, {
    auth: {token},
    autoConnect: false,
    forceNew: true,
    reconnection: false,
    timeout: 5000,
    transports: ["websocket"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("connect_error", reject);
      socket.connect();
    });
  } finally {
    socket.disconnect();
  }
};

type Server = Awaited<ReturnType<typeof launch>>;
const exercise = async (server: Server, name: string, work: () => Promise<void>): Promise<void> => {
  const samples: Sample[] = [];
  for (let round = 0; round < 4; round++) {
    await work();
    samples.push(await server.sample());
  }
  const first = samples[0];
  const last = samples[samples.length - 1];
  report.push(
    `${name} post-GC heap ${samples.map((s) => mib(s.heapUsed)).join(" → ")} MiB, objects Δ ${last.objects - first.objects}`
  );
};
const average = (name: string, samples: Sample[]): number => {
  assert.equal(samples.length, runs);
  const mean = samples.reduce((total, s) => total + s.rss, 0) / runs;
  report.push(
    `${name} mean startup RSS ${mib(mean)} MiB (${samples.map((s) => mib(s.rss)).join(", ")})`
  );
  return mean;
};

const run = async (): Promise<void> => {
  const mongoUri = await smokeMongoUri({
    databaseName: `memory${crypto.randomUUID().replaceAll("-", "")}`,
  });
  const apiSamples: Sample[] = [];
  const todoSamples: Sample[] = [];
  let todoMean = 0;
  for (let run = 0; run < runs; run++) {
    const api = await launch("api", mongoUri);
    try {
      const health = (await (await request(`${api.url}/health`)).json()) as {healthy: boolean};
      assert.equal(health.healthy, true);
      apiSamples.push(await api.sample("startup"));
      if (run !== runs - 1) {
        continue;
      }
      average("Standard API", apiSamples);
      const login = async (email: string): Promise<string> => {
        const credentials = {email, password: crypto.randomUUID()};
        await (
          await request(`${api.url}/api/auth/sign-up/email`, undefined, {
            ...credentials,
            name: "Memory test",
          })
        ).text();
        const res = await request(`${api.url}/api/auth/sign-in/email`, undefined, credentials);
        const {token} = (await res.json()) as {token: string};
        assert.ok(token);
        return token;
      };
      const token = await login("test@example.com");
      const other = await login("second@example.com");
      const create = async (bearer: string): Promise<string> => {
        const res = await request(`${api.url}/todos`, bearer, {title: "memory test"}, 201);
        const {data} = (await res.json()) as {data: {_id: string}};
        assert.ok(data._id);
        return data._id;
      };
      const ownId = await create(token);
      const otherId = await create(other);
      for (let i = 0; i < runs; i++) {
        const todos = await launch("todos", mongoUri, api.url);
        try {
          const list = async (): Promise<void> => {
            const response = await request(`${todos.url}/todos`, token);
            const {data} = (await response.json()) as {data: {_id: string}[]};
            assert.deepEqual(
              data.map((item) => item._id),
              [ownId]
            );
          };
          await list();
          todoSamples.push(await todos.sample("startup"));
          await (await request(`${todos.url}/todos`, undefined, undefined, 401)).text();
          await (await request(`${todos.url}/todos`, "invalid", undefined, 401)).text();
          await (await request(`${todos.url}/todos/${ownId}`, token)).text();
          await (await request(`${todos.url}/todos/${otherId}`, token, undefined, 403)).text();
          await (await request(`${todos.url}/todos`, token, {}, 405)).text();
          if (i === runs - 1) {
            await (await request(`${api.url}/api/auth/sign-out`, other, {})).text();
            await (await request(`${todos.url}/todos`, other, undefined, 401)).text();
            await exercise(todos, "400 authenticated lists", async () => {
              for (let j = 0; j < 100; j++) {
                await list();
              }
            });
          }
        } finally {
          await todos.stop();
        }
      }
      todoMean = average("Authenticated Todos", todoSamples);
      await exercise(api, "400 session checks", async () => {
        for (let j = 0; j < 100; j++) {
          await (await request(`${api.url}/auth/me`, token)).text();
        }
      });
      await exercise(api, "100 socket connections", async () => {
        for (let j = 0; j < 25; j++) {
          await connect(api.url, token);
        }
      });
      await (await request(`${api.url}/api/auth/sign-out`, token, {})).text();
      await (await request(`${api.url}/auth/me`, token, undefined, 401)).text();
      await assert.rejects(connect(api.url, token));
      await exercise(api, `${jobBatches * 100} in-process jobs`, async () => {
        for (let batch = 0; batch < jobBatches; batch++) {
          await api.sample("jobs");
        }
      });
    } finally {
      await api.stop();
    }
  }
  const workers: Sample[] = [];
  for (let i = 0; i < runs; i++) {
    const worker = await launch("worker", mongoUri);
    try {
      workers.push(worker.initial);
      if (i === runs - 1) {
        await exercise(worker, `${jobBatches * 100} standalone jobs`, async () => {
          for (let batch = 0; batch < jobBatches; batch++) {
            await worker.sample("jobs");
          }
        });
      }
    } finally {
      await worker.stop();
    }
  }
  average("Standalone worker", workers);
  assert.ok(todoMean > 0 && todoMean <= budget, "Authenticated Todos startup exceeds 128 MiB");
};

try {
  await run();
} finally {
  console.info(report.join("\n"));
  if (process.env.MEMORY_REPORT) {
    await Bun.write(process.env.MEMORY_REPORT, report.join("\n"));
  }
  await stopSmokeMongo();
}
