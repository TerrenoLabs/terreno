import {SigningApp, type TerrenoPlugin} from "@terreno/api";
import express from "express";
import {createExampleSigningRuntime} from "./exampleSigningPorts";

const RETENTION_DAYS = 365 * 7;

export const isSigningEnabled = (): boolean => process.env.SIGNING_ENABLED === "true";

interface ControlState {
  isDraining: boolean;
}

/**
 * Test-only control endpoints, never mounted in production: GET /signing/test/mailbox,
 * POST /signing/test/worker/restart (redeliver queued mail as a restarted worker would) and
 * POST /signing/test/drain {enabled}.
 */
const controlPlugin = (
  mailbox: unknown[],
  state: ControlState,
  deliverPending: () => Promise<unknown>
): TerrenoPlugin => ({
  register: (app: express.Application): void => {
    if (process.env.NODE_ENV === "production") {
      return;
    }
    app.get("/signing/test/mailbox", (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({data: mailbox});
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
    app.post("/signing/test/drain", express.json(), (req, res) => {
      state.isDraining = req.body?.enabled === true;
      res.setHeader("Cache-Control", "no-store");
      res.json({data: {enabled: state.isDraining}});
    });
  },
});

export const createExampleSigning = (): {app: SigningApp; mailbox: TerrenoPlugin} => {
  const secret = process.env.SIGNING_KMS_SECRET ?? "example-signing-development-secret";
  if (process.env.NODE_ENV === "production" && !process.env.SIGNING_KMS_SECRET) {
    throw new Error("SIGNING_KMS_SECRET is required when signing is enabled in production");
  }
  const runtime = createExampleSigningRuntime(secret);
  const state: ControlState = {isDraining: false};
  const app = new SigningApp({
    drain: () => state.isDraining,
    ports: runtime.ports,
    retention: {periodDays: RETENTION_DAYS},
  });
  return {
    app,
    mailbox: controlPlugin(runtime.mailbox, state, () => app.deliverPending()),
  };
};
