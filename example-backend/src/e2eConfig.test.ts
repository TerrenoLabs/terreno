import {describe, expect, it} from "bun:test";
import fs from "node:fs";
import path from "node:path";

describe("example-frontend playwright config", () => {
  const source = fs.readFileSync(
    path.resolve(import.meta.dir, "../../example-frontend/playwright.config.ts"),
    "utf8"
  );

  it("gives the backend webServer a DOCUMENT_LINK_SECRET default", () => {
    expect(source).toContain(
      'DOCUMENT_LINK_SECRET: process.env.DOCUMENT_LINK_SECRET ?? "e2e-document-link-secret"'
    );
  });

  it("never sets NODE_ENV, so the dev outbox is mounted", () => {
    expect(source).not.toContain("NODE_ENV");
  });
});
