import {rbacUserPlugin} from "@terreno/api";
import mongoose from "mongoose";
import {DEFAULT_USER_ROLE} from "../rbacRoles";
import type {UserDocument, UserModel} from "../types/models/userTypes";
import {addDefaultPlugins} from "./modelPlugins";

const userSchema = new mongoose.Schema<UserDocument, UserModel>(
  {
    admin: {
      default: false,
      description: "Whether the user has administrator access",
      type: Boolean,
    },
    betterAuthId: {
      description: "Identifier linking to the Better Auth session provider",
      index: true,
      sparse: true,
      type: String,
    },
    email: {
      description: "The user's email address, used for authentication",
      lowercase: true,
      required: true,
      trim: true,
      type: String,
      unique: true,
    },
    name: {
      description: "The user's display name",
      required: true,
      trim: true,
      type: String,
    },
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

// terreno:example-start
// `roles` holds the user's RBAC role names (access.ts). New users get the `todoUser` role (rbacRoles.ts);
// terreno:example-end
// terreno:minimal-start
// // `roles` holds the user's RBAC role names (access.ts). New users get the `appUser` role (rbacRoles.ts);
// terreno:minimal-end
// the seed adds `operator` to the admin, which grants the /users/:id/security recovery routes.
userSchema.plugin(rbacUserPlugin, {defaultRoles: [DEFAULT_USER_ROLE]});

addDefaultPlugins(userSchema);

userSchema.method("getDisplayName", function (this: UserDocument): string {
  return this.name;
});

export const User = mongoose.model<UserDocument, UserModel>("User", userSchema);

User.findByEmail = async function (email: string): Promise<UserDocument | null> {
  return this.findOneOrNone({email: email.toLowerCase()});
};
