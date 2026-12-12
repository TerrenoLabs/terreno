import {describe, expect, it} from "bun:test";

import {Permissions} from "../permissions";
import {defineRoutes, sortRoutesBySpecificity} from "./defineRoutes";
import {toFetch} from "./toFetch";

describe("route specificity", () => {
  it("orders a literal segment before a :param and a * whatever the key order", () => {
    const paths = sortRoutesBySpecificity([
      {path: "/help/*"},
      {path: "/help/:id"},
      {path: "/help/search"},
    ]).map((route) => route.path);

    expect(paths).toEqual(["/help/search", "/help/:id", "/help/*"]);
  });

  it("keeps the written order for routes of equal specificity", () => {
    const routes = [
      {path: "/a/:x", tag: 1},
      {path: "/a/:y", tag: 2},
    ];

    expect(sortRoutesBySpecificity(routes).map((route) => route.tag)).toEqual([1, 2]);
  });

  it("serves GET /help/search through toFetch when /help/:id is declared first", async () => {
    const table = defineRoutes("/notes", {
      "GET /help/:id": {
        allowAnonymous: true,
        handler: async ({params}) => ({id: params.id, route: "id"}),
        permissions: [Permissions.IsAny],
      },
      "GET /help/search": {
        allowAnonymous: true,
        handler: async () => ({route: "search"}),
        permissions: [Permissions.IsAny],
      },
    });
    const handler = toFetch(table, {rateLimit: false} as never);

    const search = await handler(new Request("http://localhost/notes/help/search"));
    const byId = await handler(new Request("http://localhost/notes/help/abc"));

    expect(await search.json()).toMatchObject({data: {route: "search"}});
    expect(await byId.json()).toMatchObject({data: {id: "abc", route: "id"}});
  });
});
