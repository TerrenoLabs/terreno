import {createHash} from "node:crypto";
import {readMeProfile, type TerrenoUserModel, type UserModel, updateMeProfile} from "../auth";
import type {BetterAuthInstance} from "../betterAuthSetup";
import type {AuthOptions} from "../expressServer";
import {createMcpFetchHandler, type MCPServerOptions} from "../mcp/server";
import type {AnyTerrenoAccess} from "../rbac/types";
import type {RouteDef, RouteInput, RouteTable} from "./defineRoutes";
import {reply} from "./reply";

type MeResult = Awaited<ReturnType<typeof readMeProfile>>;

const meReply = (result: MeResult): unknown => {
  if ("data" in result) {
    return result.data;
  }
  return reply(result.status, result.message ? {message: result.message} : undefined);
};

/** `GET` and `PATCH /auth/me` as fetch routes, answering as the Express routes do. */
export const meFetchRoutes = ({
  accessControl,
  authOptions,
  userModel,
}: {
  accessControl?: AnyTerrenoAccess;
  authOptions?: AuthOptions;
  userModel: TerrenoUserModel | UserModel;
}): RouteTable => {
  const model = userModel as TerrenoUserModel;
  const userId = (input: RouteInput): string | undefined => {
    const user = input.user as {_id?: unknown; id?: unknown} | undefined;
    return user?.id ? String(user.id) : undefined;
  };
  return {
    routes: [
      {
        allowAnonymous: false,
        handle: async (input) =>
          meReply(await readMeProfile({accessControl, userId: userId(input), userModel: model})),
        method: "GET",
        path: "/auth/me",
        status: 200,
        unwrapResponse: false,
      },
      {
        allowAnonymous: false,
        handle: async (input) =>
          meReply(
            await updateMeProfile({
              authOptions,
              body: input.body,
              userId: userId(input),
              userModel: model,
            })
          ),
        method: "PATCH",
        path: "/auth/me",
        status: 200,
        unwrapResponse: false,
      },
    ],
  };
};

/** `GET /openapi.json` with the ETag and `If-None-Match` behaviour the Express route has. */
export const openApiFetchRoutes = (getDocument: () => unknown): RouteTable => {
  const route: RouteDef = {
    allowAnonymous: true,
    handle: async () => undefined,
    method: "GET",
    path: "/openapi.json",
    raw: async ({request}) => {
      const body = JSON.stringify(getDocument());
      const etag = `"${createHash("sha256").update(body).digest("hex").substring(0, 16)}"`;
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, {headers: {etag}, status: 304});
      }
      return new Response(body, {headers: {"content-type": "application/json", etag}, status: 200});
    },
    status: 200,
    unwrapResponse: true,
  };
  return {routes: [route]};
};

/** Better Auth's own handler, mounted under its base path. */
export const betterAuthFetchRoutes = ({
  auth,
  basePath,
}: {
  auth: BetterAuthInstance;
  basePath: string;
}): RouteTable => ({
  routes: [
    {
      allowAnonymous: true,
      handle: async () => undefined,
      method: "ALL",
      path: `${basePath}/*`,
      raw: ({request}) => auth.handler(request),
      status: 200,
      unwrapResponse: true,
    },
  ],
});

/** `/mcp` over the SDK's web-standard streamable HTTP transport. */
export const mcpFetchRoutes = (options: MCPServerOptions): RouteTable => {
  const handler = createMcpFetchHandler(options);
  return {
    routes: [
      {
        allowAnonymous: true,
        handle: async () => undefined,
        method: "ALL",
        path: "/mcp",
        raw: ({request}) => handler(request),
        status: 200,
        unwrapResponse: true,
      },
    ],
  };
};
