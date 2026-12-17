import {Permissions} from "../../permissions";
import {z} from "../../zodOpenApi";
import {defineRoutes} from "../defineRoutes";
import {toFetch} from "../toFetch";

/** A db-free app: two routes, no Mongo. Bundled and run on workerd by workers.test.ts. */
const table = defineRoutes("", {
  "GET /ping": {
    allowAnonymous: true,
    handler: () => "pong",
    permissions: [Permissions.IsAny],
  },
  "POST /echo": {
    allowAnonymous: true,
    body: z.object({count: z.number()}).strict(),
    handler: ({body}) => ({count: body.count}),
    permissions: [Permissions.IsAny],
  },
});

const handle = toFetch(table, {rateLimit: false});

export default {fetch: (request: Request): Promise<Response> => handle(request)};
