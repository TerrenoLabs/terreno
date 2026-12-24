import {
  APIError,
  createBetterAuth,
  getMongoClientFromMongoose,
  logger,
  Membership,
  Organization,
  runSeedCli,
  type SeedStep,
  seedBetterAuthUser,
} from "@terreno/api";
import mongoose from "mongoose";

import {access} from "../access";
// terreno:example-start
import {Todo} from "../models/todo";
// terreno:example-end
import {User} from "../models/user";
// terreno:example-start
import {DEFAULT_USER_ROLE} from "../rbacRoles";
// terreno:example-end
import {buildBetterAuthConfig} from "../utils/betterAuthConfig";
import {connectToMongoDB} from "../utils/database";

if (process.env.NODE_ENV === "production") {
  throw new Error("Development seed users cannot be created in production");
}

const SEED_USERS = [
  {
    admin: false,
    email: "test@example.com",
    name: "Test User",
    password: "testpassword123",
  },
  {
    admin: true,
    email: "admin@example.com",
    name: "Admin User",
    password: "testpassword123",
  },
];

// terreno:example-start
const SEED_TODO_TITLES = ["Try the todo list", "Add your own todo"];
// terreno:example-end

const seedSteps: SeedStep[] = [
  {
    description: "Create login-ready development users and reconcile profile fields",
    name: "users",
    run: async (context) => {
      if (context.dryRun) {
        for (const user of SEED_USERS) {
          const existing = await User.findByEmail(user.email);
          context.changes.push({
            change: existing ? "updated" : "created",
            count: 1,
            key: JSON.stringify({email: user.email}),
            model: User.modelName,
          });
        }
        return;
      }

      const config = buildBetterAuthConfig();
      if (!config) {
        throw new APIError({
          status: 500,
          title: "Seed users require Better Auth to be enabled",
        });
      }
      // Sign-up stays open on the seed's own instance, so AUTH_SIGN_UP=closed still seeds users.
      const auth = createBetterAuth({
        config: {...config, signUp: {mode: "open"}},
        mongoClient: getMongoClientFromMongoose(),
        userModel: User,
      });
      for (const definition of SEED_USERS) {
        const user = await seedBetterAuthUser({
          auth,
          user: definition,
          userModel: User,
        });
        user.admin = definition.admin;
        const roles = user.roles ?? [];
        // terreno:example-start
        if (!definition.admin && !roles.includes(DEFAULT_USER_ROLE)) {
          user.roles = [...roles, DEFAULT_USER_ROLE];
        }
        // terreno:example-end
        if (definition.admin && !roles.includes("operator")) {
          user.roles = [...roles, "operator"];
        }
        await user.save();
      }
    },
  },
  {
    description: "Create the default organization and attach the admin as org-admin",
    name: "organization",
    run: async (context) => {
      await access.roles.seedDefaults();
      const existing = await Organization.findOneOrNone({name: "Terreno Template App"});
      if (context.dryRun) {
        context.changes.push({
          change: existing ? "updated" : "created",
          count: 1,
          key: JSON.stringify({name: "Terreno Template App"}),
          model: Organization.modelName,
        });
        return;
      }
      const admin = await User.findByEmail("admin@example.com");
      if (!admin) {
        throw new APIError({
          status: 500,
          title: "Default organization requires admin@example.com",
        });
      }
      const organization =
        existing ??
        (await Organization.create({
          name: "Terreno Template App",
          ownerId: admin._id,
        }));
      const membership = await Membership.findOneOrNone({
        organizationId: organization._id,
        userId: admin._id,
      });
      if (!membership) {
        await Membership.create({
          organizationId: organization._id,
          roleName: "org-admin",
          userId: admin._id,
        });
      }
    },
  },
  // terreno:example-start
  {
    description: "Create two starter todos for test@example.com when it has none",
    name: "todos",
    run: async (context) => {
      const owner = await User.findByEmail("test@example.com");
      if (!owner) {
        if (context.dryRun) {
          return;
        }
        throw new APIError({status: 500, title: "Seed todos require test@example.com"});
      }
      const existing = await Todo.countDocuments({ownerId: owner._id});
      if (existing > 0) {
        return;
      }
      if (context.dryRun) {
        context.changes.push({
          change: "created",
          count: SEED_TODO_TITLES.length,
          key: JSON.stringify({ownerId: String(owner._id)}),
          model: Todo.modelName,
        });
        return;
      }
      for (const title of SEED_TODO_TITLES) {
        await Todo.create({ownerId: owner._id, title});
      }
    },
  },
  // terreno:example-end
];

const main = async (): Promise<void> => {
  const cli = await runSeedCli({
    allowProductionReset: () => process.env.ALLOW_SEED_RESET === "true",
    connect: connectToMongoDB,
    disconnect: async () => {
      await mongoose.disconnect();
    },
    name: "bun run seed",
    steps: seedSteps,
  });
  if (cli.help) {
    logger.info(cli.help);
  }
  process.exit(cli.exitCode);
};

main().catch((error: unknown) => {
  logger.error(`Seed failed: ${error}`);
  process.exit(1);
});
