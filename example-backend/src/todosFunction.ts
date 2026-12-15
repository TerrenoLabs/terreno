import type {} from "@terreno/api/expressUser";
import {modelRouter} from "@terreno/api/modelRouter";
import {OwnerQueryFilter, Permissions} from "@terreno/api/permissions";
import express from "express";
import mongoose from "mongoose";
import {Todo} from "./models/todo";
import {User} from "./models/user";

interface Identity {
  data?: {id?: string; permissions?: {todo?: string[]}};
}

/** Mount only the owner-scoped read surface. Writes still run the API's sync and notification hooks. */
export const createTodosFunction = async ({
  authOrigin,
  mongoUri,
}: {
  authOrigin: string;
  mongoUri: string;
}): Promise<express.Application> => {
  const me = new URL("/auth/me", authOrigin);
  if (
    me.protocol !== "https:" &&
    !(me.protocol === "http:" && ["127.0.0.1", "localhost"].includes(me.hostname))
  ) {
    throw new TypeError("Use HTTPS for the authentication service");
  }
  await mongoose.connect(mongoUri);
  const app = express();
  app.use(
    "/todos",
    async (req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      if (req.method !== "GET" || !/^\/(?:[^/]+\/?)?$/.test(req.path)) {
        res.sendStatus(405);
        return;
      }
      const authorization = req.get("authorization");
      if (!authorization?.startsWith("Bearer ")) {
        res.sendStatus(401);
        return;
      }
      try {
        const response = await fetch(me, {
          headers: {authorization},
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          await response.body?.cancel();
          res.sendStatus(
            response.status === 401 || response.status === 403 ? response.status : 503
          );
          return;
        }
        const {data} = (await response.json()) as Identity;
        const action = req.path === "/" ? "list" : "read";
        const actions = data?.permissions?.todo;
        if (!data?.id || !Array.isArray(actions) || !actions.includes(action)) {
          res.sendStatus(403);
          return;
        }
        const user = await User.findById(data.id);
        if (!user || user.disabled) {
          res.sendStatus(403);
          return;
        }
        req.user = user;
      } catch {
        res.sendStatus(503);
        return;
      }
      next();
    },
    modelRouter(Todo, {
      permissions: {
        create: [],
        delete: [],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsOwner],
        update: [],
      },
      queryFields: ["completed", "created", "ownerId"],
      queryFilter: OwnerQueryFilter,
      sort: "-created",
      validation: {validateQuery: true},
    })
  );
  return app;
};
