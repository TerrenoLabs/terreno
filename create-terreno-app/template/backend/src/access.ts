// terreno:example-start
import {createAccess, modelCrudDescriptions, OwnerScope, terrenoStatements} from "@terreno/api";
// terreno:example-end
// terreno:minimal-start
// import {createAccess, terrenoStatements} from "@terreno/api";
// terreno:minimal-end
import mongoose from "mongoose";

import {User} from "./models/user";
import {appDefaultRoles} from "./rbacRoles";

export const appStatements = {
  ...terrenoStatements,
  // terreno:example-start
  todo: ["create", "read", "update", "delete", "list"],
  // terreno:example-end
} as const;

export const access = createAccess({
  connection: mongoose.connection,
  defaultRoles: appDefaultRoles,
  organizations: true,
  // terreno:example-start
  scopes: {
    "todo.delete": OwnerScope(),
    "todo.list": OwnerScope(),
    "todo.read": OwnerScope(),
    "todo.update": OwnerScope(),
  },
  statementDescriptions: {todo: modelCrudDescriptions("todos")},
  // terreno:example-end
  statements: appStatements,
  userModel: User,
});
