import type {RoleDefinition} from "@terreno/api";

/** Baseline role every new user receives; Terreno's shipped `member` role grants nothing. */
export const DEFAULT_USER_ROLE = "todoUser";

export const appDefaultRoles: RoleDefinition[] = [
  {
    description: "Baseline role for signed-up users: full CRUD on their own todos",
    displayName: "Todo User",
    name: DEFAULT_USER_ROLE,
    permissions: {
      todo: ["create", "read", "update", "delete", "list"],
    },
  },
];
