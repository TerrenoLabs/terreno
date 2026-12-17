import {describe, expect, it} from "bun:test";

import {announcementHelpRoutes} from "../helpRoutes";

// toFetch serves the first route whose pattern matches; defineRoutes orders literal paths first.
const firstMatch = (path: string): string | undefined => {
  const {routes} = announcementHelpRoutes({basePath: "/announcements"});
  return routes.find((route) => {
    if (route.method !== "GET") {
      return false;
    }
    const pattern = new RegExp(`^${route.path.replace(/:[^/]+/g, "[^/]+")}$`);
    return pattern.test(path);
  })?.path;
};

describe("announcement help route order", () => {
  it("routes /help/search to search, not to /help/:id", () => {
    expect(firstMatch("/announcements/help/search")).toBe("/announcements/help/search");
  });

  it("still routes an id to /help/:id", () => {
    expect(firstMatch("/announcements/help/507f1f77bcf86cd799439011")).toBe(
      "/announcements/help/:id"
    );
  });
});
