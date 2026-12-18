import type {RoleDefinition} from "@terreno/api";

/** Role available for explicit assignment; Terreno's shipped `member` role grants nothing. */
// terreno:example-start
export const DEFAULT_USER_ROLE = "todoUser";
// terreno:example-end
// terreno:minimal-start
// export const DEFAULT_USER_ROLE = "appUser";
// terreno:minimal-end

export const appDefaultRoles: RoleDefinition[] = [
  // terreno:example-start
  {
    description: "Full CRUD on the assigned user’s own todos",
    displayName: "Todo User",
    name: DEFAULT_USER_ROLE,
    permissions: {
      todo: ["create", "read", "update", "delete", "list"],
    },
  },
  // terreno:example-end
  // terreno:minimal-start
  // {
  //   description: "Baseline role for signed-up users; add permissions as you add models",
  //   displayName: "App User",
  //   name: DEFAULT_USER_ROLE,
  //   permissions: {},
  // },
  // terreno:minimal-end
];
