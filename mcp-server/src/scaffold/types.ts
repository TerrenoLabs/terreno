export const FIELD_TYPES = ["String", "Number", "Boolean", "Date", "ObjectId"] as const;

export type ResourceFieldType = (typeof FIELD_TYPES)[number];

export interface ResourceField {
  /** camelCase; not _id, id, ownerId, created, updated, deleted */
  name: string;
  type: ResourceFieldType;
  required?: boolean;
  unique?: boolean;
  /** ObjectId only */
  ref?: string;
  /** Literal source text, as `generate model` takes today */
  default?: string;
}

export type ResourcePart = "sync" | "admin" | "test" | "screens";

export interface ResourceSpec {
  /** PascalCase, /^[A-Z][A-Za-z0-9]*$/, not "User" */
  name: string;
  /** At least one */
  fields: ResourceField[];
  /** Default [] */
  skip?: ResourcePart[];
}

export interface ProjectFiles {
  /** Relative to the project root, e.g. "backend" */
  backendDir: string;
  /** e.g. "frontend" */
  frontendDir: string;
  /** Path relative to the project root; undefined when the file does not exist */
  read: (path: string) => string | undefined;
  /** True when the caller cannot see the whole project (hosted MCP) */
  partial?: boolean;
}

export type PlanAction = "create" | "edit" | "skip" | "conflict" | "manual";

export interface PlanEntry {
  /** Relative to the project root */
  path: string;
  action: PlanAction;
  /** create, edit: the whole file after the change; manual: the snippet to place */
  content?: string;
  /** edit: unified diff */
  diff?: string;
  /** skip, conflict, manual */
  reason?: string;
}

export interface ResourceInfo {
  name: string;
  collection: string;
  routePath: string;
}

export interface ResourcePlan {
  resource: ResourceInfo;
  entries: PlanEntry[];
  /** Commands to run after applying */
  postSteps: string[];
  warnings: string[];
}

export interface PlanContext {
  spec: ResourceSpec;
  project: ProjectFiles;
  resource: ResourceInfo;
  /** Project-relative path of the backend `src` directory */
  backendSrc: string;
  /** camelCase form of the resource name, e.g. todoItem */
  camelName: string;
  /** Parts push plan-level warnings here; planResource returns them */
  warnings: string[];
}

export interface PlanResourceArgs {
  spec: ResourceSpec;
  project: ProjectFiles;
}

export interface ApplyResourcePlanArgs {
  plan: ResourcePlan;
  root: string;
  force?: boolean;
}
