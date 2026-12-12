import {APIError, createOpenApiBuilder, defineRoutes, modelRouter, Permissions} from "@terreno/api";
import type express from "express";
import type mongoose from "mongoose";

import {getProjectModel} from "../models/project";
import {
  mountModelRegistration,
  mountObservabilityRoutes,
} from "../observability/routes/observabilityRouteAccess";
import type {ProjectDocument} from "../types";

export const addProjectRoutes = (
  router: express.Router,
  options?: {openApiOptions?: Record<string, unknown>}
): void => {
  // Registered before modelRouter so `/:id` does not shadow them.
  const table = defineRoutes("/gpt/projects", {
    "DELETE /:id/memories/:memoryId": {
      handler: async ({params, user}) => {
        const {id, memoryId} = params;
        const userId = (user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;

        const project = await getProjectModel().findById(id);
        if (!project) {
          throw new APIError({status: 404, title: "Project not found"});
        }
        if (project.userId.toString() !== userId?.toString()) {
          throw new APIError({status: 403, title: "Not authorized"});
        }

        const memoryIndex = project.memories.findIndex((m) => m._id?.toString() === memoryId);
        if (memoryIndex === -1) {
          throw new APIError({status: 404, title: "Memory not found"});
        }

        project.memories.splice(memoryIndex, 1);
        await project.save();

        return {deleted: true};
      },
      permissions: [Permissions.IsAuthenticated],
    },
    "POST /:id/memories": {
      handler: async ({body, params, user}) => {
        const {category, text} = (body ?? {}) as {category?: string; text?: unknown};
        const userId = (user as {_id?: mongoose.Types.ObjectId} | undefined)?._id;

        if (!text || typeof text !== "string") {
          throw new APIError({status: 400, title: "text is required"});
        }

        const project = await getProjectModel().findById(params.id);
        if (!project) {
          throw new APIError({status: 404, title: "Project not found"});
        }
        if (project.userId.toString() !== userId?.toString()) {
          throw new APIError({status: 403, title: "Not authorized"});
        }

        project.memories.push({category, source: "user", text});
        await project.save();

        return project.memories[project.memories.length - 1];
      },
      permissions: [Permissions.IsAuthenticated],
    },
  });
  const openApi = (): ReturnType<typeof createOpenApiBuilder> =>
    createOpenApiBuilder(options?.openApiOptions ?? {}).withTags(["gpt"]);
  mountObservabilityRoutes(router, table, [], {
    "DELETE /gpt/projects/:id/memories/:memoryId": openApi()
      .withSummary("Remove a memory from a project")
      .withPathParameter("id", {type: "string"})
      .withPathParameter("memoryId", {type: "string"})
      .withResponse(200, {data: {type: "object"}})
      .build(),
    "POST /gpt/projects/:id/memories": openApi()
      .withSummary("Add a memory to a project")
      .withPathParameter("id", {type: "string"})
      .withRequestBody({
        category: {type: "string"},
        text: {type: "string"},
      })
      .withResponse(200, {data: {type: "object"}})
      .build(),
  });

  mountModelRegistration(
    router,
    modelRouter("/gpt/projects", getProjectModel(), {
      ...options?.openApiOptions,
      permissions: {
        create: [Permissions.IsAuthenticated],
        delete: [Permissions.IsOwner],
        list: [Permissions.IsAuthenticated],
        read: [Permissions.IsOwner],
        update: [Permissions.IsOwner],
      },
      preCreate: (body, ctx) =>
        ({
          ...body,
          userId: (ctx.user as {_id?: mongoose.Types.ObjectId} | undefined)?._id,
        }) as unknown as ProjectDocument,
      queryFields: ["userId"],
      queryFilter: (user?: {id?: string}) => ({userId: user?.id}),
      sort: "-updated",
    })
  );
};
