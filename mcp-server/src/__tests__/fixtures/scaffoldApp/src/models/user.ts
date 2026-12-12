import mongoose from "mongoose";
import _passportLocalMongoose from "passport-local-mongoose";
import type {UserDocument, UserModel} from "../types/models/userTypes";
import {addDefaultPlugins} from "./modelPlugins";

// Handle bundling interop: some bundlers wrap the export.
const passportLocalMongoose =
  typeof _passportLocalMongoose === "function"
    ? _passportLocalMongoose
    : (_passportLocalMongoose as {default: typeof _passportLocalMongoose}).default;

const userSchema = new mongoose.Schema<UserDocument, UserModel>(
  {
    admin: {
      default: false,
      description: "Whether the user has administrator access",
      type: Boolean,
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

userSchema.plugin(passportLocalMongoose, {usernameField: "email"});

addDefaultPlugins(userSchema);

export const User = mongoose.model<UserDocument, UserModel>("User", userSchema);
