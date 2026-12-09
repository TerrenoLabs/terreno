import {existsSync, readFileSync} from "node:fs";
import {join} from "node:path";

import {applyResourcePlan} from "../../scaffold/applyResourcePlan.js";
import {planResource} from "../../scaffold/planResource.js";
import type {ResourcePart, ResourcePlan, ResourceSpec} from "../../scaffold/types.js";
import {
  BACKEND_WORKSPACE_DIR_NAMES,
  FRONTEND_WORKSPACE_DIR_NAMES,
  resolveFirstWorkspaceDir,
  resolveTerrenoProjectRoot,
} from "../projectRoot.js";

export interface ScaffoldResourceArgs {
  name: string;
  fields: ResourceSpec["fields"];
  skip?: ResourcePart[];
  dryRun?: boolean;
  force?: boolean;
}

export interface ScaffoldResourceOutput {
  applied: boolean;
  written: string[];
  plan: ResourcePlan;
}

export type ScaffoldResourceResult =
  | {ok: true; output: ScaffoldResourceOutput}
  | {ok: false; message: string};

/** Plans a resource for the project the server runs in; applies it only when `dryRun` is false. */
export const scaffoldResource = async ({
  dryRun = true,
  fields,
  force = false,
  name,
  skip,
}: ScaffoldResourceArgs): Promise<ScaffoldResourceResult> => {
  const root = resolveTerrenoProjectRoot();
  const backendDir = resolveFirstWorkspaceDir(root, BACKEND_WORKSPACE_DIR_NAMES);
  const frontendDir = resolveFirstWorkspaceDir(root, FRONTEND_WORKSPACE_DIR_NAMES);
  if (!backendDir || !frontendDir) {
    return {message: `Could not find a backend/ and frontend/ directory from ${root}`, ok: false};
  }
  try {
    const plan = planResource({
      project: {
        backendDir,
        frontendDir,
        read: (path) => {
          const full = join(root, path);
          return existsSync(full) ? readFileSync(full, "utf-8") : undefined;
        },
      },
      spec: {fields, name, skip},
    });
    if (dryRun) {
      return {ok: true, output: {applied: false, plan, written: []}};
    }
    const {written} = await applyResourcePlan({force, plan, root});
    return {ok: true, output: {applied: true, plan, written}};
  } catch (error) {
    return {message: error instanceof Error ? error.message : String(error), ok: false};
  }
};
