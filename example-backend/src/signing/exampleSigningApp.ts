import path from "node:path";
import {APIError, logger, SigningApp, type TerrenoPlugin} from "@terreno/api";
import express from "express";
import {getWebOrigins} from "../utils/betterAuthConfig";
import {createExampleSigningRuntime, type ExampleSigningRuntime} from "./exampleSigningPorts";

const RETENTION_DAYS = 365 * 7;
const WORKER_INTERVAL_MS = 30_000;
const DEVELOPMENT_SECRET = "example-signing-development-secret";

export const isSigningEnabled = (): boolean => process.env.SIGNING_ENABLED === "true";

/** The control endpoints exist only when a test run asks for them, and never in production. */
const areTestRoutesEnabled = (): boolean =>
  process.env.SIGNING_TEST_ROUTES === "true" && process.env.NODE_ENV !== "production";

interface ControlState {
  isDraining: boolean;
}

/** Per-IP guest allowance while SIGNING_TEST_ROUTES is on; the default applies otherwise. */
const TEST_RUN_ATTEMPTS_PER_IP = 5000;

/**
 * Test-only control endpoints, mounted only with `SIGNING_TEST_ROUTES=true` outside production:
 * GET /signing/test/mailbox (mail the example provider accepted since this process started),
 * POST /signing/test/worker/restart (runs the delivery worker once, redelivering queued mail),
 * POST /signing/test/mail/hold {enabled} (the provider refuses mail, as an outage would) and
 * POST /signing/test/drain {enabled}.
 */
const controlPlugin = ({
  deliverPending,
  runtime,
  state,
}: {
  deliverPending: () => Promise<unknown>;
  runtime: ExampleSigningRuntime;
  state: ControlState;
}): TerrenoPlugin => ({
  register: (app: express.Application): void => {
    if (!areTestRoutesEnabled()) {
      return;
    }
    app.get("/signing/test/mailbox", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({data: runtime.mailbox});
    });
    app.post("/signing/test/worker/restart", express.json(), async (_req, res, next) => {
      try {
        await deliverPending();
        res.setHeader("Cache-Control", "no-store");
        res.json({data: {restarted: true}});
      } catch (error) {
        next(error);
      }
    });
    app.post("/signing/test/mail/hold", express.json(), (req, res) => {
      const isHeld = req.body?.enabled === true;
      runtime.holdMail(isHeld);
      res.setHeader("Cache-Control", "no-store");
      res.json({data: {enabled: isHeld}});
    });
    app.post("/signing/test/drain", express.json(), (req, res) => {
      state.isDraining = req.body?.enabled === true;
      res.setHeader("Cache-Control", "no-store");
      res.json({data: {enabled: state.isDraining}});
    });
  },
});

/**
 * The delivery worker: once the server is up, and then on a timer, it sends mail a crash or a
 * provider outage left queued and closes envelopes past their deadline.
 */
const workerPlugin = (app: SigningApp): TerrenoPlugin => {
  const runOnce = async (): Promise<void> => {
    try {
      await app.deliverPending();
      await app.expireOverdue();
    } catch (error) {
      logger.warn("Signing worker pass failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  return {
    onServerCreated: (server): void => {
      void runOnce();
      const timer = setInterval(() => void runOnce(), WORKER_INTERVAL_MS).unref();
      server.once("close", () => clearInterval(timer));
    },
    register: (): void => {},
  };
};

/** Exact browser origins allowed to send the guest session cookie; wildcard entries never are. */
const allowedOrigins = (): string[] => {
  const fromEnv = process.env.SIGNING_ALLOWED_ORIGINS?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return (fromEnv ?? getWebOrigins()).filter((origin) => !origin.includes("*"));
};

export interface ExampleSigning {
  app: SigningApp;
  plugins: TerrenoPlugin[];
  /** Key id and PEM public key to pin when verifying evidence offline. */
  publicKey: ExampleSigningRuntime["publicKey"];
}

export const createExampleSigning = (): ExampleSigning => {
  // The adapters below keep documents on local disk and seal with a key derived from a known
  // development secret. Neither is acceptable for real agreements, so production refuses to start.
  if (process.env.NODE_ENV === "production") {
    throw new APIError({
      status: 500,
      title:
        "SIGNING_ENABLED needs production storage, KMS and mail adapters; the example adapters are for development and tests only",
    });
  }
  const runtime = createExampleSigningRuntime({
    dataDirectory: process.env.SIGNING_DATA_DIR ?? path.resolve(process.cwd(), ".devdata/signing"),
    secret: process.env.SIGNING_KMS_SECRET ?? DEVELOPMENT_SECRET,
  });
  const state: ControlState = {isDraining: false};
  const app = new SigningApp({
    allowedOrigins: allowedOrigins(),
    drain: () => state.isDraining,
    // A test run sends every recipient's requests from one address, which the default per-IP
    // allowance would refuse partway through. Only the test-only switch raises it.
    ...(areTestRoutesEnabled() ? {maxAttemptsPerIp: TEST_RUN_ATTEMPTS_PER_IP} : {}),
    ports: runtime.ports,
    retention: {periodDays: RETENTION_DAYS},
  });
  return {
    app,
    plugins: [
      controlPlugin({deliverPending: () => app.deliverPending(), runtime, state}),
      workerPlugin(app),
    ],
    publicKey: runtime.publicKey,
  };
};
