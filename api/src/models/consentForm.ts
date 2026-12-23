import mongoose from "mongoose";
import {createdUpdatedPlugin, findExactlyOne, findOneOrNone, isDeletedPlugin} from "../plugins";
import type {ConsentFormDocument, ConsentFormModel} from "../types/consentForm";

const consentFormTypeValues = [
  "agreement",
  "privacy",
  "hipaa",
  "research",
  "terms",
  "custom",
] as const;

const consentFormSchema = new mongoose.Schema<ConsentFormDocument, ConsentFormModel>(
  {
    active: {
      default: false,
      description: "Whether this consent form is currently active and available to users",
      type: Boolean,
    },
    agreeButtonText: {
      default: "I Agree",
      description: "Label text for the agreement button",
      type: String,
    },
    allowDecline: {
      default: false,
      description: "Whether users are allowed to decline the consent form",
      type: Boolean,
    },
    captureSignature: {
      default: false,
      description: "Whether to require a drawn or typed signature when the user agrees",
      type: Boolean,
    },
    checkboxes: {
      default: [],
      description: "List of checkboxes the user must interact with before agreeing",
      type: [
        {
          confirmationPrompt: {
            description: "Optional prompt shown when the user checks this checkbox",
            type: String,
          },
          label: {
            description: "Display label for the checkbox",
            required: true,
            type: String,
          },
          required: {
            default: false,
            description: "Whether this checkbox must be checked before the user can agree",
            type: Boolean,
          },
        },
      ],
    },
    content: {
      description:
        'Locale-keyed map of Markdown content for this form (e.g. {"en": "# Terms\\n..."})',
      of: String,
      required: true,
      type: Map,
    },
    declineButtonText: {
      default: "Decline",
      description: "Label text for the decline button (only shown when allowDecline is true)",
      type: String,
    },
    defaultLocale: {
      default: "en",
      description: "Default locale to use when the requested locale is not available",
      type: String,
    },
    order: {
      default: 0,
      description: "Display order relative to other consent forms (lower numbers appear first)",
      required: true,
      type: Number,
    },
    required: {
      default: true,
      description: "Whether users must complete this form before accessing the application",
      type: Boolean,
    },
    requireScrollToBottom: {
      default: false,
      description: "Whether users must scroll to the bottom of the form content before agreeing",
      type: Boolean,
    },
    slug: {
      description:
        "URL-safe identifier for this form, combined with version to uniquely identify a form",
      index: true,
      required: true,
      trim: true,
      type: String,
    },
    title: {
      description: "Human-readable title of the consent form",
      required: true,
      trim: true,
      type: String,
    },
    type: {
      description: "Category of consent form",
      enum: consentFormTypeValues,
      required: true,
      type: String,
    },
    version: {
      default: 1,
      description:
        "Version number of this form. Incrementing the version requires users to re-consent",
      required: true,
      type: Number,
    },
    versionEvent: {
      afterUserId: {
        description: "Last user of the last finished batch; a reclaimed event resumes after it",
        hideFromOpenApi: true,
        type: String,
      },
      claimedAt: {
        description:
          "Set on claim and refreshed after every batch; a processing event older than 15 minutes may be reclaimed",
        type: Date,
      },
      claimToken: {
        description:
          "Random token of the worker that owns the event; refreshes and completion only apply for this token",
        hideFromOpenApi: true,
        type: String,
      },
      completedAt: {
        description: "Set when every batch ran, or when a newer version superseded this event",
        type: Date,
      },
      nextBatchIndex: {
        description: "Index of the next audience batch to run, kept across reclaims",
        hideFromOpenApi: true,
        type: Number,
      },
      notify: {
        description: "Whether built-in notifications are sent to affected users",
        type: Boolean,
      },
      status: {
        description:
          "Dispatch state of the new-version event. Unset on forms created before events existed, which are never dispatched",
        enum: ["pending", "processing", "done"],
        type: String,
      },
    },
  },
  {
    strict: "throw",
    // The claim token fences dispatch workers, so it never leaves the server.
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        const event = ret.versionEvent as Record<string, unknown> | undefined;
        if (event) {
          delete event.claimToken;
        }
        return ret;
      },
      virtuals: true,
    },
    toObject: {virtuals: true},
  }
);

consentFormSchema.index({slug: 1, version: 1}, {unique: true});

consentFormSchema.plugin(createdUpdatedPlugin);
consentFormSchema.plugin(isDeletedPlugin);
consentFormSchema.plugin(findOneOrNone);
consentFormSchema.plugin(findExactlyOne);

export const ConsentForm =
  (mongoose.models.ConsentForm as ConsentFormModel | undefined) ??
  mongoose.model<ConsentFormDocument, ConsentFormModel>("ConsentForm", consentFormSchema);
