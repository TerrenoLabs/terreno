import type mongoose from "mongoose";
import type {FindExactlyOnePlugin, FindOneOrNonePlugin} from "../plugins";

export interface ConsentFormCheckbox {
  label: string;
  required: boolean;
  confirmationPrompt?: string;
}

export type ConsentFormType = "agreement" | "privacy" | "hipaa" | "research" | "terms" | "custom";

// biome-ignore lint/complexity/noBannedTypes: No methods.
export type ConsentFormMethods = {};

export interface ConsentFormStatics
  extends FindExactlyOnePlugin<ConsentFormDocument>,
    FindOneOrNonePlugin<ConsentFormDocument> {}

export interface ConsentFormModel
  extends mongoose.Model<ConsentFormDocument, object, ConsentFormMethods>,
    ConsentFormStatics {}

export type ConsentVersionEventStatus = "pending" | "processing" | "done";

export interface ConsentVersionEvent {
  status?: ConsentVersionEventStatus;
  notify?: boolean;
  claimToken?: string;
  claimedAt?: Date;
  completedAt?: Date;
  /** Last user of the last finished batch, so a reclaimed event resumes after it. */
  afterUserId?: string;
  /** Index of the next batch to run, so a resumed event keeps counting batches. */
  nextBatchIndex?: number;
}

export interface ConsentFormDocument extends mongoose.Document {
  _id: mongoose.Types.ObjectId;
  title: string;
  slug: string;
  version: number;
  versionEvent?: ConsentVersionEvent;
  order: number;
  type: ConsentFormType;
  content: Map<string, string>;
  defaultLocale: string;
  active: boolean;
  captureSignature: boolean;
  requireScrollToBottom: boolean;
  checkboxes: ConsentFormCheckbox[];
  agreeButtonText: string;
  allowDecline: boolean;
  declineButtonText: string;
  required: boolean;
  created: Date;
  updated: Date;
  deleted: boolean;
}
