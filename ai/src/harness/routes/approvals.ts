import {
  defineRoutes,
  type ModelRouterOptions,
  modelRouter,
  type PermissionMethod,
  Permissions,
  z,
} from "@terreno/api";
import type express from "express";
import {
  mountModelRegistration,
  mountObservabilityRoutes,
} from "../../observability/routes/observabilityRouteAccess";
import type {HarnessApprovalDocument} from "../../types/harness";
import {HARNESS_APPROVAL_STATUSES} from "../../types/harness";
import {harnessError} from "../errors";
import type {Harness} from "../harness";
import {registerHarnessApproval} from "../models/harnessApproval";
import {actionAccessDenied, loadOr404} from "./events";
import {instanceActionDocs} from "./routeDocs";

const approveBody = z
  .object({reason: z.string().trim().min(1).optional()})
  .strict()
  .describe("Optional reason recorded with the approval");

const rejectBody = z
  .object({reason: z.string().trim().min(1)})
  .strict()
  .describe("Why the approval is rejected; required");

/**
 * Mount `/harness/approvals` on `router`: list and read the approvals the caller may
 * decide, and `approve` / `reject` instance actions. Approvers come from `harness`'s
 * registry at request time.
 */
export const addHarnessApprovalRoutes = (
  router: express.IRouter,
  {basePath, harness, openApi}: {basePath: string; harness: Harness; openApi?: unknown}
): void => {
  const model = registerHarnessApproval();

  // Without a document (the pre-check) defer to the document check, like IsOwner.
  const canApprove: PermissionMethod<HarnessApprovalDocument> = (method, user, approval) =>
    approval ? harness.mayApprove({approval, method, user}) : true;

  const decide = async ({
    approved,
    body,
    id,
    user,
  }: {
    approved: boolean;
    body: {reason?: string} | undefined;
    id: string;
    user: Parameters<typeof canApprove>[1];
  }): Promise<HarnessApprovalDocument> => {
    const doc = await loadOr404(
      (found) => model.findOneOrNone({_id: found}) as never,
      id,
      "Approval"
    );
    if (!(await canApprove("update", user, doc as unknown as HarnessApprovalDocument))) {
      throw actionAccessDenied({
        detail: "You may not decide this approval",
        method: "update",
        model: "HarnessApproval",
      });
    }
    // HarnessApprovalConflictError is already a 409 APIError.
    return harness.decideApproval((doc as unknown as HarnessApprovalDocument)._id, {
      approved,
      // Validated by the route's zod body schema.
      reason: body?.reason,
      userId: user?.id,
    });
  };

  // Before the CRUD router, whose read path would otherwise see `/:id/approve` first.
  const table = defineRoutes(`${basePath}/approvals`, {
    "POST /:id/approve": {
      body: approveBody,
      handler: ({body, params, user}) =>
        decide({approved: true, body, id: params.id, user: user as never}),
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /:id/reject": {
      body: rejectBody,
      handler: ({body, params, user}) =>
        decide({approved: false, body, id: params.id, user: user as never}),
      permissions: [Permissions.IsAuthenticated],
    },
  });
  mountObservabilityRoutes(
    router,
    table,
    [],
    instanceActionDocs({
      actions: [
        {
          body: approveBody,
          description: "Approve a pending approval; wakes the task waiting on it.",
          name: "approve",
          summary: "Approve a harness approval",
        },
        {
          body: rejectBody,
          description: "Reject a pending approval with a reason; wakes the task waiting on it.",
          name: "reject",
          summary: "Reject a harness approval",
        },
      ],
      basePath: `${basePath}/approvals`,
      openApi,
      tag: "harnessapprovals",
    })
  );

  mountModelRegistration(
    router,
    modelRouter(`${basePath}/approvals`, model, {
      ...(openApi
        ? {openApi: openApi as ModelRouterOptions<HarnessApprovalDocument>["openApi"]}
        : {}),
      permissions: {
        create: [],
        delete: [],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsAuthenticated, canApprove],
        update: [],
      },
      queryFields: ["rootTaskId", "taskId"],
      // Approvers are code, so the inbox is filtered in memory; pagination runs after it.
      queryFilter: async (user) => {
        if (!user) {
          return null;
        }
        const approvable = await harness.approvableApprovals({user});
        if (approvable.length === 0) {
          return null;
        }
        return {
          _id: {$in: approvable.map((approval) => approval._id)},
          status: HARNESS_APPROVAL_STATUSES.pending,
        };
      },
      sort: "created _id",
    })
  );
};

export const assertValidBasePath = (basePath: string): string => {
  if (!basePath.startsWith("/") || basePath.endsWith("/")) {
    throw harnessError({
      detail: `HarnessApp basePath must start with "/" and not end with "/": "${basePath}"`,
      kind: "configInvalid",
    });
  }
  return basePath;
};
