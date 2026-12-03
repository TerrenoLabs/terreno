import {createAccess, modelCrudDescriptions, OwnerScope, terrenoStatements} from "@terreno/api";
import mongoose from "mongoose";

import {User} from "./models/user";
import {appDefaultRoles} from "./rbacRoles";

export const appStatements = {
  ...terrenoStatements,
  todo: ["create", "read", "update", "delete", "list"],
} as const;

export const access = createAccess({
  connection: mongoose.connection,
  defaultRoles: appDefaultRoles,
  organizations: true,
  scopes: {
    "todo.delete": OwnerScope(),
    "todo.list": OwnerScope(),
    "todo.read": OwnerScope(),
    "todo.update": OwnerScope(),
  },
  statementDescriptions: {todo: modelCrudDescriptions("todos")},
  statements: appStatements,
  userModel: User,
});
