import {modelRouter, Permissions} from "@terreno/api";
import {User} from "../models/user";

export const usersRouter = modelRouter("/users", User, {
  permissions: {
    create: [Permissions.IsAdmin],
    delete: [Permissions.IsAdmin],
    list: [Permissions.IsAuthenticated],
    read: [Permissions.IsAuthenticated],
    update: [Permissions.IsAdmin],
  },
  queryFields: ["email", "name"],
  sort: "name",
});
