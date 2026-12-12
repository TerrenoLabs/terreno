import type express from "express";

import type {TerrenoUserModel, User} from "../auth";
import {APIError} from "../errors";
import {defineRoutes, type RouteDef, type RouteSpec, type RouteTable} from "../http/defineRoutes";
import {guardRoutes} from "../http/guardRoutes";
import {mountRoutes} from "../http/mountRoutes";
import {Permissions} from "../permissions";
import type {TerrenoPlugin} from "../terrenoPlugin";
import type {AnyTerrenoAccess} from "./types";

const pathParam = (value: string | string[] | undefined, title: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new APIError({status: 400, title});
  }
  return value;
};

export interface RbacRouterOptions {
  access: AnyTerrenoAccess;
  userModel: TerrenoUserModel;
  basePath?: string;
}

export const rbacRouter = ({
  access,
  userModel,
  basePath = "/rbac",
}: RbacRouterOptions): TerrenoPlugin => {
  const fetchRoutes: RouteTable = {routes: []};
  return {
    // Filled by `register`, which builds the table; `toFetch` reads it afterwards.
    fetchRoutes,
    register: (app: express.Application): void => {
      const statements = new Map<string, string>();
      const rbacRoute = <T>(
        {key, statement}: {key: string; statement: string},
        spec: Omit<RouteSpec<T>, "permissions">
      ): RouteSpec<T> => {
        statements.set(`${key.split(" ")[0]} ${basePath}${key.split(" ")[1]}`, statement);
        // The access guard decides what the caller may do; the route itself needs a signed-in one.
        return {...spec, permissions: [Permissions.IsAny], unwrapResponse: true};
      };
      const table = defineRoutes(basePath, {
        "DELETE /roles/:name": rbacRoute(
          {key: "DELETE /roles/:name", statement: "manageRoles"},
          {
            handler: async ({params, user}) => {
              if (!user) {
                throw new APIError({status: 401, title: "Unauthorized"});
              }
              await access.roles.remove({
                actor: user,
                roleName: pathParam(params.name, "Role name is required"),
              });
              return undefined;
            },
            status: 204,
          }
        ),
        "GET /roles": rbacRoute(
          {key: "GET /roles", statement: "read"},
          {
            handler: async () => ({data: await access.roles.list()}),
          }
        ),
        "GET /statements": rbacRoute(
          {key: "GET /statements", statement: "read"},
          {
            handler: async () => ({
              data: {
                statementDescriptions: access.statementDescriptions,
                statements: access.statements,
              },
            }),
          }
        ),
        "GET /users/:id/permissions": rbacRoute(
          {key: "GET /users/:id/permissions", statement: "read"},
          {
            handler: async ({params}) => {
              const user = await userModel.findById(pathParam(params.id, "User id is required"));
              if (!user) {
                throw new APIError({status: 404, title: "User not found"});
              }
              const permissions = await access.getPermissions({user: user as never});
              const withRoles = user as {roles?: string[]};
              return {data: {permissions, roles: withRoles.roles ?? []}};
            },
          }
        ),
        "PATCH /roles/:name": rbacRoute(
          {key: "PATCH /roles/:name", statement: "manageRoles"},
          {
            handler: async ({body, params, user}) => {
              if (!user) {
                throw new APIError({status: 401, title: "Unauthorized"});
              }
              const role = await access.roles.update({
                actor: user,
                changes: body as never,
                roleName: pathParam(params.name, "Role name is required"),
              });
              return {data: role};
            },
          }
        ),
        "POST /roles": rbacRoute(
          {key: "POST /roles", statement: "manageRoles"},
          {
            handler: async ({body, user}) => {
              if (!user) {
                throw new APIError({status: 401, title: "Unauthorized"});
              }
              const role = await access.roles.create({actor: user, role: body as never});
              return {data: role};
            },
            status: 201,
          }
        ),
        "POST /roles/:name/preview": rbacRoute(
          {key: "POST /roles/:name/preview", statement: "manageRoles"},
          {
            handler: async ({body, params}) => {
              const diff = await access.roles.previewRoleChange({
                permissions: (body as {permissions: never}).permissions,
                roleName: pathParam(params.name, "Role name is required"),
              });
              return {data: diff};
            },
          }
        ),
        "POST /users/:id/roles/preview": rbacRoute(
          {key: "POST /users/:id/roles/preview", statement: "assignRoles"},
          {
            handler: async ({body, params, user}) => {
              const {roleNames} = body as {roleNames?: string[]};
              if (!Array.isArray(roleNames)) {
                throw new APIError({status: 400, title: "roleNames is required"});
              }
              const diff = await access.roles.previewAssignment({
                actor: user as User,
                roleNames,
                userId: pathParam(params.id, "User id is required"),
              });
              return {data: diff};
            },
          }
        ),
        "PUT /users/:id/roles": rbacRoute(
          {key: "PUT /users/:id/roles", statement: "assignRoles"},
          {
            handler: async ({body, params, user}) => {
              if (!user) {
                throw new APIError({status: 401, title: "Unauthorized"});
              }
              const {roleNames} = body as {roleNames?: string[]};
              if (!Array.isArray(roleNames)) {
                throw new APIError({status: 400, title: "roleNames is required"});
              }
              await access.roles.assign({
                actor: user,
                roleNames,
                userId: pathParam(params.id, "User id is required"),
              });
              return {data: {success: true}};
            },
          }
        ),
      });
      const guardsFor = (route: RouteDef): express.RequestHandler[] => [
        access.middleware({rbac: [statements.get(`${route.method} ${route.path}`) as never]}),
      ];
      fetchRoutes.routes = guardRoutes(table, guardsFor).routes;
      mountRoutes(app, table, {middleware: guardsFor});
    },
  };
};
