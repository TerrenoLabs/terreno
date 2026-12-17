import {APIError} from "../../errors";
import {Permissions} from "../../permissions";
import {z} from "../../zodOpenApi";
import {defineRoutes} from "../defineRoutes";
import {toFetch} from "../toFetch";

// A db-free route table: the entry the workerd bundle test compiles.
const routes = defineRoutes("/ping", {
  "GET /": {
    handler: async () => ({pong: true}),
    permissions: [Permissions.IsAny],
  },
  "POST /echo": {
    body: z.object({text: z.string()}).strict(),
    handler: async ({body}) => {
      if (body.text === "boom") {
        throw new APIError({status: 400, title: "boom"});
      }
      return {text: body.text};
    },
    permissions: [Permissions.IsAny],
  },
});

export default {fetch: toFetch(routes)};
