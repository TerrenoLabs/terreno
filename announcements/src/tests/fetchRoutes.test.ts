import {describe, expect, it} from "bun:test";
import {toFetch} from "@terreno/api";

import {AnnouncementsApp} from "../announcementsApp";

const routeKeys = (): string[] =>
  new AnnouncementsApp().fetchRoutes().routes.map((route) => `${route.method} ${route.path}`);

describe("AnnouncementsApp.fetchRoutes", () => {
  it("serves the announcement and event CRUD routes, not only the custom routes", () => {
    const keys = routeKeys();

    for (const key of [
      "GET /announcements",
      "POST /announcements",
      "GET /announcements/:id",
      "PATCH /announcements/:id",
      "DELETE /announcements/:id",
      "GET /announcement-acknowledgements",
      "GET /announcement-impressions/:id",
      "GET /announcement-click-events",
    ]) {
      expect(keys).toContain(key);
    }
  });

  it("puts the custom routes ahead of /announcements/:id", () => {
    const keys = routeKeys();

    expect(keys.indexOf("GET /announcements/pending")).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf("GET /announcements/pending")).toBeLessThan(
      keys.indexOf("GET /announcements/:id")
    );
  });

  it("builds the CRUD routers once, so register and fetchRoutes share them", () => {
    const app = new AnnouncementsApp();
    const findRead = (): unknown =>
      app
        .fetchRoutes()
        .routes.find((route) => route.method === "GET" && route.path === "/announcements/:id");

    const first = findRead();

    expect(first).toBeDefined();
    expect(findRead()).toBe(first);
  });

  it("answers an anonymous CRUD request through toFetch with 401, not 404", async () => {
    const handler = toFetch(new AnnouncementsApp().fetchRoutes(), {rateLimit: false} as never);

    const response = await handler(new Request("http://localhost/announcement-acknowledgements"));

    expect(response.status).toBe(401);
  });
});
