import {describe, expect, it} from "bun:test";

// Assumed interface (implementation file `store/workspace.ts`):
//   workspaceHeaders(selectedOrganizationId: string | null | undefined): Record<string, string>
// `null` / `undefined` / "" mean **Personal**. The same function feeds the request client's
// `headers` and the `/gpt/prompt` SSE fetch.
import {workspaceHeaders} from "./workspace";

describe("workspaceHeaders", () => {
  it("sends X-Organization-Id for a picked organization", () => {
    expect(workspaceHeaders("64b7f0c2a1b2c3d4e5f60718")).toEqual({
      "X-Organization-Id": "64b7f0c2a1b2c3d4e5f60718",
    });
  });

  it("sends no X-Organization-Id for Personal (null)", () => {
    expect(workspaceHeaders(null)).toEqual({});
    expect(Object.keys(workspaceHeaders(null))).not.toContain("X-Organization-Id");
  });

  it("sends no X-Organization-Id when nothing is stored or the stored value is empty", () => {
    expect(workspaceHeaders(undefined)).toEqual({});
    expect(workspaceHeaders("")).toEqual({});
  });
});
