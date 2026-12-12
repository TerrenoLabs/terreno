import {toCamelName, toResourceInfo} from "./naming.js";
import {plan as planBackendTest} from "./parts/backendTest.js";
import {plan as planModel} from "./parts/model.js";
import {plan as planRoute} from "./parts/route.js";
import {plan as planScreens} from "./parts/screens.js";
import {
  FIELD_TYPES,
  type PlanContext,
  type PlanResourceArgs,
  type ResourcePlan,
  type ResourceSpec,
} from "./types.js";

const RESERVED_FIELDS = new Set(["_id", "id", "ownerId", "created", "updated", "deleted"]);

const validateSpec = (spec: ResourceSpec): void => {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(spec.name)) {
    throw new Error("Resource name must be PascalCase, for example Note");
  }
  if (spec.name === "User") {
    throw new Error("User is managed by the framework");
  }
  if (spec.fields.length === 0) {
    throw new Error("Pass at least one field");
  }
  const seen = new Set<string>();
  for (const field of spec.fields) {
    if (RESERVED_FIELDS.has(field.name)) {
      throw new Error(`Field "${field.name}" is reserved`);
    }
    if (seen.has(field.name)) {
      throw new Error(`Field "${field.name}" is listed twice`);
    }
    seen.add(field.name);
    if (!/^[a-z][A-Za-z0-9]*$/.test(field.name)) {
      throw new Error("Field name must be camelCase, for example dueDate");
    }
    if (!FIELD_TYPES.includes(field.type)) {
      throw new Error(
        `Unknown field type "${field.type}". Use String, Number, Boolean, Date or ObjectId`
      );
    }
    if (field.ref !== undefined && field.type !== "ObjectId") {
      throw new Error(`Field "${field.name}": ref needs type ObjectId`);
    }
  }
};

/** Plans every file a resource needs as typed entries; writes nothing. */
export const planResource = ({project, spec}: PlanResourceArgs): ResourcePlan => {
  validateSpec(spec);
  const warnings: string[] = [];
  const context: PlanContext = {
    backendSrc: `${project.backendDir}/src`,
    camelName: toCamelName(spec.name),
    project,
    resource: toResourceInfo(spec.name),
    spec,
    warnings,
  };
  if (spec.skip?.includes("sync") && !spec.skip.includes("screens")) {
    warnings.push("Screens need a synced collection; skipped.");
  }
  return {
    entries: [
      ...planModel(context),
      ...planRoute(context),
      ...planBackendTest(context),
      ...planScreens(context),
    ],
    postSteps: ["bun run sdk"],
    resource: context.resource,
    warnings,
  };
};
