import type mongoose from "mongoose";

export type GptSkillScope = "user" | "global";

/** Who made a skill: shipped with the app (`builtIn`), an admin, or a user. */
export type GptSkillSource = "builtIn" | "admin" | "user";

/** A reference file stored with a skill; `gcsKey` never leaves the server. */
export interface GptSkillFile {
  filename: string;
  gcsKey: string;
  mimeType: string;
  size: number;
}

export interface GptSkillDocument extends mongoose.Document<mongoose.Types.ObjectId> {
  /** Frontmatter `version` of the built-in skill last seeded; unset for other skills. */
  builtInVersion?: string;
  created: Date;
  deleted: boolean;
  description: string;
  enabled: boolean;
  files: GptSkillFile[];
  instructions: string;
  name: string;
  ownerId?: mongoose.Types.ObjectId;
  scope: GptSkillScope;
  source: GptSkillSource;
  updated: Date;
  userId?: mongoose.Types.ObjectId;
}

export type GptSkillModel = mongoose.Model<GptSkillDocument>;
