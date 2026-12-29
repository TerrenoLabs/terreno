import {
  APIError,
  createdUpdatedPlugin,
  findExactlyOne,
  findOneOrNone,
  isDeletedPlugin,
  logger,
} from "@terreno/api";
import mongoose from "mongoose";
import type {FeatureFlagDocument, FeatureFlagModel} from "./types";

const featureFlagSchema = new mongoose.Schema<FeatureFlagDocument, FeatureFlagModel>(
  {
    archived: {
      default: false,
      description:
        "Archived flags are excluded from evaluation. Use this instead of deleting flags to prevent bloat as new features are added.",
      type: Boolean,
    },
    defaultVariant: {
      description:
        "OpenFeature defaultVariant key. Returned when the flag is disabled or errors during evaluation. " +
        "For boolean flags, must be 'on' or 'off'. For variant flags, must be one of the keys in `variants`. " +
        "Auto-populated on save when omitted (boolean → 'off', variant → first variant key).",
      required: false,
      type: String,
    },
    description: {
      default: "",
      description: "Explanation of what this flag controls",
      type: String,
    },
    enabled: {
      default: false,
      description: "Global kill switch — if false, flag is off for everyone",
      type: Boolean,
    },
    key: {
      description: "Unique identifier for the flag, e.g., 'new-checkout-flow'",
      required: true,
      trim: true,
      type: String,
      unique: true,
    },
    name: {
      description: "Human-readable display name",
      required: true,
      type: String,
    },
    rolloutPercentage: {
      default: 100,
      description: "For boolean flags with no matching rules: percentage of users who get true",
      max: 100,
      min: 0,
      type: Number,
    },
    rules: [
      {
        enabled: {
          description:
            "Whether the flag/variant is turned on when this rule matches. For boolean flags this is the override value; for variant flags it gates whether the forced variant applies.",
          type: Boolean,
        },
        field: {
          description:
            "User field to match against (use with operator + value). Supports dot notation, e.g., 'email', 'admin', 'address.zip'. Use field/operator/value together, OR segment alone.",
          type: String,
        },
        operator: {
          description:
            "Comparison operator for field-based rules (use with field + value). Use field/operator/value together, OR segment alone.",
          enum: ["eq", "neq", "in", "nin", "gt", "lt", "contains"],
          type: String,
        },
        segment: {
          description:
            "Name of a registered segment function, e.g., 'pro-users'. Use segment alone, OR field/operator/value together.",
          type: String,
        },
        value: {
          description:
            "Value to compare against (use with field + operator). String, number, boolean, or array for in/nin. Use field/operator/value together, OR segment alone.",
          type: mongoose.Schema.Types.Mixed,
        },
        variant: {
          description:
            "For variant flags only: forced variant key when this rule matches. Use field/operator/value together, OR segment alone.",
          type: String,
        },
      },
    ],
    type: {
      default: "boolean",
      description: "Boolean toggle or multi-variant A/B test",
      enum: ["boolean", "variant"],
      type: String,
    },
    variants: [
      {
        key: {
          description: "Variant identifier, e.g., 'control', 'variant-a'",
          required: true,
          type: String,
        },
        weight: {
          description: "Percentage weight for assignment (0-100, all must sum to 100)",
          max: 100,
          min: 0,
          required: true,
          type: Number,
        },
      },
    ],
  },
  {strict: "throw", toJSON: {virtuals: true}, toObject: {virtuals: true}}
);

featureFlagSchema.plugin(createdUpdatedPlugin);
featureFlagSchema.plugin(isDeletedPlugin);
featureFlagSchema.plugin(findExactlyOne);
featureFlagSchema.plugin(findOneOrNone);

featureFlagSchema.index({archived: 1, enabled: 1});

featureFlagSchema.pre("save", function () {
  if (this.type === "variant") {
    if (!this.variants || this.variants.length === 0) {
      throw new APIError({
        status: 400,
        title: "Variant flags must have at least one variant",
      });
    }
    const totalWeight = this.variants.reduce((sum, v) => sum + v.weight, 0);
    if (totalWeight !== 100) {
      throw new APIError({
        detail: `Total weight is ${totalWeight}, expected 100`,
        status: 400,
        title: "Variant weights must sum to 100",
      });
    }
  }

  if (
    this.defaultVariant === undefined ||
    this.defaultVariant === null ||
    this.defaultVariant === ""
  ) {
    if (this.type === "boolean") {
      this.set("defaultVariant", "off");
    } else if (this.type === "variant" && this.variants?.length) {
      this.set("defaultVariant", this.variants[0].key);
    }
  }

  if (this.defaultVariant) {
    if (this.type === "boolean") {
      if (this.defaultVariant !== "on" && this.defaultVariant !== "off") {
        throw new APIError({
          status: 400,
          title: "Boolean flags must use defaultVariant 'on' or 'off'",
        });
      }
    } else if (this.type === "variant") {
      const keys = new Set(this.variants.map((v) => v.key));
      if (!keys.has(this.defaultVariant)) {
        throw new APIError({
          status: 400,
          title: "defaultVariant must match one of the variant keys",
        });
      }
    }
  }
});

export const FeatureFlag = mongoose.model<FeatureFlagDocument, FeatureFlagModel>(
  "FeatureFlag",
  featureFlagSchema
);

/**
 * Pre-configured admin model config for the FeatureFlag model.
 *
 * Pass this directly to `AdminApp({ models: [...] })` so downstream consumers
 * don't have to manually configure displayName, listFields, and routePath.
 *
 * @example
 * ```typescript
 * import {featureFlagAdminConfig} from "@terreno/feature-flags";
 * import {AdminApp} from "@terreno/admin-backend";
 *
 * new TerrenoApp({userModel: User})
 *   .register(new FeatureFlagsApp({segments}))
 *   .register(new AdminApp({models: [featureFlagAdminConfig]}))
 *   .start();
 * ```
 */
const featureFlagAdminConfigValue = {
  displayName: "Feature Flags",
  filters: [{defaultValue: false, field: "archived", kind: "boolean" as const}],
  listFields: ["key", "name", "type", "enabled", "defaultVariant", "created"],
  model: FeatureFlag,
  routePath: "/feature-flags",
};

const warnedLegacyAdminConfigs = new WeakSet<object>();

export const featureFlagAdminConfig = new Proxy(featureFlagAdminConfigValue, {
  get(target, property, receiver) {
    if (!warnedLegacyAdminConfigs.has(target)) {
      warnedLegacyAdminConfigs.add(target);
      logger.warn(
        "[feature-flags] featureFlagAdminConfig is deprecated. Use new FeatureFlagsApp() and register it with TerrenoApp — see docs/how-to/admin-import-prebuilt.md"
      );
    }
    return Reflect.get(target, property, receiver);
  },
});
