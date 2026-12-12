import type express from "express";
import {type Application, Router} from "express";
import type mongoose from "mongoose";

import type {AccountSecurityApp} from "../accountSecurity/accountSecurityApp";
import {
  mountOrgSecurityRoutes,
  type OrgRecoveryOptions,
} from "../accountSecurity/orgSecurityRoutes";
import type {OpenApiMiddleware} from "../api";
import type {TerrenoUserModel, User} from "../auth";
import {APIError, ConflictError, ForbiddenError, NotFoundError} from "../errors";
import {
  defineRoutes,
  prefixRoutes,
  type RouteDef,
  type RouteHandlerContext,
  type RouteSpec,
  type RouteTable,
} from "../http/defineRoutes";
import {guardRoutes} from "../http/guardRoutes";
import {mountRoutes} from "../http/mountRoutes";
import {logger} from "../logger";
import {createOpenApiBuilder, type OpenApiSchemaProperty} from "../openApiBuilder";
import {Permissions} from "../permissions";
import {findOneOrNoneFor} from "../plugins";
import type {AnyTerrenoAccess} from "../rbac/types";
import type {TerrenoApp} from "../terrenoApp";
import type {TerrenoPlugin} from "../terrenoPlugin";
import type {MembershipDocument} from "../types/membership";
import type {OrganizationDocument} from "../types/organization";
import {assertNotLastOrgAdmin} from "./membershipGuards";
import {
  assertOrganizationSlugAvailable,
  Membership,
  Organization,
  organizationSlugFromName,
} from "./organizationModel";
import {registerOrganizationSettings} from "./organizationSettings";
import {assertOrganizationEnabled, isPlatformOrgActor, runWithOrgContext} from "./orgContext";

const escapeRegularExpression = (value: string): string => {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

const findUserForAttach = async (
  userModel: TerrenoUserModel,
  args: {email: string; userId: string}
): Promise<User | null> => {
  if (args.email) {
    return findOneOrNoneFor(userModel, {
      email: {$options: "i", $regex: `^${escapeRegularExpression(args.email)}$`},
    } as never);
  }
  if (args.userId) {
    return findOneOrNoneFor(userModel, {_id: args.userId} as never);
  }
  throw new APIError({status: 400, title: "email or userId is required"});
};

export interface OrgAuditEvent {
  actorId?: string;
  organizationId?: string;
  organizationLabel?: string;
  verb:
    | "created"
    | "updated"
    | "disabled"
    | "deleted"
    | "memberAttached"
    | "memberUpdated"
    | "memberRemoved";
}

export interface OrgsAppOptions {
  access: AnyTerrenoAccess;
  /**
   * The app's AccountSecurityApp. When set, org-admins get the member recovery routes at
   * `{basePath}/:orgId/members/:userId/security/*`. TerrenoApp passes the registered one.
   */
  accountSecurity?: AccountSecurityApp;
  basePath?: string;
  onOrgAudit?: (event: OrgAuditEvent, req: express.Request) => void | Promise<void>;
  /** Hardening for the org-admin recovery routes, such as `{minMembershipDays: 7}`. */
  orgRecovery?: OrgRecoveryOptions;
  /** Nested schema for `Organization.settings`. Same as `registerOrganizationSettings`. */
  settingsSchema?: mongoose.Schema;
  userModel: TerrenoUserModel;
}

const pathParam = (value: string | string[] | undefined, title: string): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new APIError({status: 400, title});
  }
  return value;
};

const userIdOf = (user: User): string => {
  if (user._id) {
    return String(user._id);
  }
  return user.id;
};

const requireUser = (caller: unknown): User => {
  const user = caller as User | undefined;
  if (!user?.id) {
    throw new APIError({status: 401, title: "Unauthorized"});
  }
  return user;
};

const emitOrgAudit = async (args: {
  event: OrgAuditEvent;
  onOrgAudit?: OrgsAppOptions["onOrgAudit"];
  req: express.Request;
}): Promise<void> => {
  if (!args.onOrgAudit) {
    return;
  }
  try {
    await args.onOrgAudit(args.event, args.req);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(`onOrgAudit failed after ${args.event.verb}: ${detail}`);
  }
};

interface OrgBody {
  disabled?: unknown;
  email?: unknown;
  name?: unknown;
  roleName?: unknown;
  settings?: OrganizationDocument["settings"];
  status?: unknown;
  userId?: unknown;
}

const loadOrganization = async (id: string): Promise<OrganizationDocument> => {
  const organization = await Organization.findOneOrNone({_id: id});
  if (!organization) {
    throw new NotFoundError("Organization not found");
  }
  return organization;
};

const loadActiveMembership = async (
  user: User,
  organizationId: OrganizationDocument["_id"]
): Promise<MembershipDocument | undefined> => {
  const membership = await Membership.findOneOrNone({
    organizationId,
    status: "active",
    userId: userIdOf(user),
  });
  return membership ?? undefined;
};

/**
 * Suspend every membership in the organization and clear each member's cached permissions, so an
 * org-admin of a disabled or deleted organization loses its grants on the next request instead of
 * after the permission cache TTL. The members are read after the update so a membership added
 * meanwhile is covered too.
 */
const suspendOrganizationMemberships = async (
  access: AnyTerrenoAccess,
  organizationId: OrganizationDocument["_id"]
): Promise<void> => {
  await Membership.updateMany({organizationId}, {status: "suspended"});
  const userIds: unknown[] = await Membership.distinct("userId", {organizationId});
  for (const userId of userIds) {
    access.invalidateCache({userId: String(userId)});
  }
};

const assertCan = async (args: {
  access: AnyTerrenoAccess;
  organization?: OrganizationDocument;
  permissions: {organization: string[]};
  user: User;
}): Promise<void> => {
  const result = await args.access.can({
    doc: args.organization,
    permissions: args.permissions,
    user: args.user,
  });
  if (result.allowed) {
    return;
  }
  throw new ForbiddenError(result.reason ?? "Access denied");
};

export class OrgsApp implements TerrenoPlugin {
  private readonly access: AnyTerrenoAccess;
  private readonly accountSecurity?: AccountSecurityApp;
  private readonly basePath: string;
  private readonly onOrgAudit?: OrgsAppOptions["onOrgAudit"];
  private readonly orgRecovery?: OrgRecoveryOptions;
  private readonly userModel: TerrenoUserModel;
  /** The org routes with full paths, set by `register` and served by `toFetch`. */
  fetchRoutes: RouteTable = {routes: []};

  constructor(options: OrgsAppOptions) {
    this.access = options.access;
    this.accountSecurity = options.accountSecurity;
    this.basePath = options.basePath ?? "/orgs";
    this.onOrgAudit = options.onOrgAudit;
    this.orgRecovery = options.orgRecovery;
    this.userModel = options.userModel;
    if (options.settingsSchema) {
      registerOrganizationSettings(options.settingsSchema);
    }
  }

  register(app: Application, openApi?: unknown, terrenoApp?: TerrenoApp): void {
    this.assertAccountSecurityRegistered(terrenoApp);
    const router = Router();
    const openApiMiddleware = openApi as OpenApiMiddleware | undefined;
    const docs = (
      summary: string,
      requestBody?: Record<string, OpenApiSchemaProperty>
    ): ReturnType<ReturnType<typeof createOpenApiBuilder>["build"]> => {
      const builder = createOpenApiBuilder({openApi: openApiMiddleware})
        .withTags(["organizations"])
        .withSummary(summary);
      if (requestBody) {
        builder.withRequestBody(requestBody);
      }
      return builder.build();
    };

    const accessFor = new Map<string, Record<string, string[]>>();
    const docsFor = new Map<string, express.RequestHandler>();
    const orgRoute = ({
      access,
      docs: routeDocs,
      handler,
      key,
      status,
    }: {
      access?: Record<string, string[]>;
      docs: express.RequestHandler;
      handler: RouteSpec["handler"];
      key: string;
      status?: number;
    }): RouteSpec => {
      if (access) {
        accessFor.set(key, access);
      }
      docsFor.set(key, routeDocs);
      // Each handler authorizes the caller itself (requireUser, assertCan), or the route's
      // access middleware does.
      return {handler, permissions: [Permissions.IsAny], status, unwrapResponse: true};
    };
    const orgRequest = (ctx: RouteHandlerContext<unknown, unknown>): express.Request => {
      return (ctx.raw?.req ?? {
        body: ctx.body,
        headers: ctx.headers,
        params: ctx.params,
        query: ctx.query,
        user: ctx.user,
      }) as express.Request;
    };

    // Declared apart so "/mine" is matched before "/:id" whatever order keys are sorted into.
    const mineTable = defineRoutes("", {
      "GET /mine": orgRoute({
        docs: docs("List organizations the caller may switch into"),
        handler: async (ctx) => {
          const user = requireUser(ctx.user);
          if (isPlatformOrgActor(user)) {
            const organizations = await Organization.find({disabled: {$ne: true}}).sort({name: 1});
            return {data: organizations};
          }
          const memberships = await Membership.find({
            roleName: "org-admin",
            status: "active",
            userId: userIdOf(user),
          });
          if (memberships.length === 0) {
            throw new ForbiddenError("Access denied");
          }
          const organizations = await Organization.find({
            _id: {$in: memberships.map((membership) => membership.organizationId)},
            disabled: {$ne: true},
          }).sort({name: 1});
          return {data: organizations};
        },
        key: "GET /mine",
      }),
    });
    const table = defineRoutes("", {
      "DELETE /:id": orgRoute({
        access: {organization: ["delete"]},
        docs: docs("Soft-delete an organization"),
        handler: async (ctx) => {
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          organization.deleted = true;
          await organization.save();
          await suspendOrganizationMemberships(this.access, organization._id);
          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: "deleted",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return undefined;
        },
        key: "DELETE /:id",
        status: 204,
      }),
      "DELETE /:id/members/:memberId": orgRoute({
        docs: docs("Remove a membership"),
        handler: async (ctx) => {
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          assertOrganizationEnabled(organization);
          const actorMembership = await loadActiveMembership(user, organization._id);
          await runWithOrgContext({membership: actorMembership, organization}, () =>
            assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["manageMembers"]},
              user,
            })
          );
          const member = await Membership.findOneOrNone({
            _id: pathParam(ctx.params.memberId, "memberId is required"),
            organizationId: organization._id,
          });
          if (!member) {
            throw new NotFoundError("Membership not found");
          }
          await assertNotLastOrgAdmin(member, "member", "suspended");
          await member.deleteOne();
          this.access.invalidateCache({userId: String(member.userId)});
          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: "memberRemoved",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return undefined;
        },
        key: "DELETE /:id/members/:memberId",
        status: 204,
      }),
      "GET /": orgRoute({
        access: {organization: ["list"]},
        docs: docs("List all organizations"),
        handler: async (_ctx) => {
          const organizations = await Organization.find({}).sort({name: 1});
          return {data: organizations};
        },
        key: "GET /",
      }),
      "GET /:id": orgRoute({
        docs: docs("Read an organization"),
        handler: async (ctx) => {
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          const membership = await loadActiveMembership(user, organization._id);
          await runWithOrgContext({membership, organization}, () =>
            assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["read"]},
              user,
            })
          );
          return {data: organization};
        },
        key: "GET /:id",
      }),
      "GET /:id/members": orgRoute({
        docs: docs("List organization members"),
        handler: async (ctx) => {
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          const membership = await loadActiveMembership(user, organization._id);
          await runWithOrgContext({membership, organization}, () =>
            assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["manageMembers"]},
              user,
            })
          );
          const members = await Membership.find({organizationId: organization._id})
            .sort({created: 1})
            .populate({path: "userId", select: "email name"});
          return {data: members};
        },
        key: "GET /:id/members",
      }),
      "PATCH /:id": orgRoute({
        docs: docs("Update an organization", {
          disabled: {description: "Disable the organization", type: "boolean"},
          name: {description: "Organization name", type: "string"},
          settings: {description: "App-defined organization settings", type: "object"},
        }),
        handler: async (ctx) => {
          const body = (ctx.body ?? {}) as OrgBody;
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          const membership = await loadActiveMembership(user, organization._id);

          const wantsDisable =
            "disabled" in body && Boolean(body.disabled) && !organization.disabled;

          await runWithOrgContext({membership, organization}, async () => {
            await assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["update"]},
              user,
            });
            if (wantsDisable) {
              await assertCan({
                access: this.access,
                organization,
                permissions: {organization: ["disable"]},
                user,
              });
            }
          });

          if (typeof body.name === "string" && body.name.trim()) {
            const trimmedName = body.name.trim();
            const slug = organizationSlugFromName(trimmedName);
            await assertOrganizationSlugAvailable(slug, organization._id);
            organization.name = trimmedName;
            organization.slug = slug;
          }
          if ("settings" in body) {
            organization.settings = body.settings;
          }
          if ("disabled" in body) {
            organization.disabled = Boolean(body.disabled);
          }
          await organization.save();
          if (wantsDisable) {
            await suspendOrganizationMemberships(this.access, organization._id);
          }

          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: wantsDisable ? "disabled" : "updated",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return {data: organization};
        },
        key: "PATCH /:id",
      }),
      "PATCH /:id/members/:memberId": orgRoute({
        docs: docs("Update a membership", {
          roleName: {
            description: "Membership role",
            type: "string",
          },
          status: {
            description: "Membership status",
            type: "string",
          },
        }),
        handler: async (ctx) => {
          const body = (ctx.body ?? {}) as OrgBody;
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          assertOrganizationEnabled(organization);
          const actorMembership = await loadActiveMembership(user, organization._id);
          await runWithOrgContext({membership: actorMembership, organization}, () =>
            assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["manageMembers"]},
              user,
            })
          );
          const member = await Membership.findOneOrNone({
            _id: pathParam(ctx.params.memberId, "memberId is required"),
            organizationId: organization._id,
          });
          if (!member) {
            throw new NotFoundError("Membership not found");
          }
          const nextRoleName = typeof body.roleName === "string" ? body.roleName : member.roleName;
          const nextStatus = typeof body.status === "string" ? body.status : member.status;
          await assertNotLastOrgAdmin(member, nextRoleName, nextStatus);
          if (typeof body.roleName === "string") {
            member.roleName = body.roleName === "org-admin" ? "org-admin" : "member";
          }
          if (typeof body.status === "string") {
            member.status = body.status === "suspended" ? "suspended" : "active";
          }
          await member.save();
          this.access.invalidateCache({userId: String(member.userId)});
          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: "memberUpdated",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return {data: member};
        },
        key: "PATCH /:id/members/:memberId",
      }),
      "POST /": orgRoute({
        access: {organization: ["create"]},
        docs: docs("Create an organization", {
          name: {description: "Organization name", required: true, type: "string"},
          settings: {description: "App-defined organization settings", type: "object"},
        }),
        handler: async (ctx) => {
          const body = (ctx.body ?? {}) as OrgBody;
          const user = requireUser(ctx.user);
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!name) {
            throw new APIError({status: 400, title: "name is required"});
          }
          await assertOrganizationSlugAvailable(organizationSlugFromName(name));
          const organization = await Organization.create({
            name,
            ownerId: userIdOf(user),
            settings: body.settings,
          });
          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: "created",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return {data: organization};
        },
        key: "POST /",
        status: 201,
      }),
      "POST /:id/members": orgRoute({
        docs: docs("Attach an existing user as a member", {
          email: {description: "Existing user email", type: "string"},
          roleName: {
            description: "Membership role",
            type: "string",
          },
          userId: {description: "Existing user id", type: "string"},
        }),
        handler: async (ctx) => {
          const body = (ctx.body ?? {}) as OrgBody;
          const user = requireUser(ctx.user);
          const organization = await loadOrganization(pathParam(ctx.params.id, "id is required"));
          assertOrganizationEnabled(organization);
          const actorMembership = await loadActiveMembership(user, organization._id);
          await runWithOrgContext({membership: actorMembership, organization}, () =>
            assertCan({
              access: this.access,
              organization,
              permissions: {organization: ["manageMembers"]},
              user,
            })
          );
          const email = typeof body.email === "string" ? body.email.trim() : "";
          const userId = typeof body.userId === "string" ? body.userId.trim() : "";
          const target = await findUserForAttach(this.userModel, {email, userId});
          if (!target) {
            throw new NotFoundError("User not found");
          }
          const existing = await Membership.findOneOrNone({
            organizationId: organization._id,
            userId: userIdOf(target),
          });
          if (existing) {
            throw new ConflictError("User is already a member");
          }
          const roleName = body.roleName === "org-admin" ? "org-admin" : "member";
          const created = await Membership.create({
            organizationId: organization._id,
            roleName,
            userId: userIdOf(target),
          });
          // Membership grants (an org-admin's admin:access) apply at once, not after the cache TTL.
          this.access.invalidateCache({userId: String(created.userId)});
          await emitOrgAudit({
            event: {
              actorId: user.id,
              organizationId: String(organization._id),
              organizationLabel: organization.name,
              verb: "memberAttached",
            },
            onOrgAudit: this.onOrgAudit,
            req: orgRequest(ctx),
          });
          return {data: created};
        },
        key: "POST /:id/members",
        status: 201,
      }),
    });
    const orgTable: RouteTable = {routes: [...mineTable.routes, ...table.routes]};
    const accessGuards = (route: RouteDef): express.RequestHandler[] => {
      const access = accessFor.get(`${route.method} ${route.path}`);
      return access ? [this.access.middleware(access)] : [];
    };
    const fetchTables: RouteTable[] = [guardRoutes(orgTable, accessGuards)];
    mountRoutes(router, orgTable, {
      middleware: (route) => {
        const docsMw = docsFor.get(`${route.method} ${route.path}`);
        return [...accessGuards(route), ...(docsMw ? [docsMw] : [])];
      },
    });

    if (this.accountSecurity) {
      const securityTable = mountOrgSecurityRoutes({
        access: this.access,
        accountSecurity: this.accountSecurity,
        orgRecovery: this.orgRecovery,
        router,
        userModel: this.userModel,
      });
      fetchTables.push(securityTable);
    }
    this.fetchRoutes = prefixRoutes(this.basePath, {
      routes: fetchTables.flatMap((fetchTable) => fetchTable.routes),
    });

    app.use(this.basePath, router);
  }

  /**
   * The org recovery routes reuse AccountSecurityApp's pipeline, which only registration wires
   * up: the AuditApp check, access control for the D9 reach check, and the user model. Refuse an
   * instance that is neither registered nor about to be on the same TerrenoApp.
   */
  private assertAccountSecurityRegistered = (terrenoApp?: TerrenoApp): void => {
    const accountSecurity = this.accountSecurity;
    if (!accountSecurity || accountSecurity.isRegistered()) {
      return;
    }
    if (terrenoApp?.getRegistrations().includes(accountSecurity)) {
      return;
    }
    throw new APIError({
      detail:
        "Register the AccountSecurityApp you pass to OrgsApp (app.register(accountSecurity)) so its audit check, access control, and user model apply to the org routes.",
      status: 500,
      title: "OrgsApp accountSecurity is not registered",
    });
  };
}
